[中文](backend-lifecycle.md) | **English**

# Backend lifecycle convergence

This document defines the target and acceptance boundaries. Implementation and behavioral validation determine which capabilities are available.

## Ownership

Host is the only client entry and owns project registration, activation, and cross-project configuration. Core retains execution, Store, and business receipt authority; the project service proves child exit and resource release. Clients keep projections and unsent input. One upgrade coordinator handles short downtime for the backend set; business views do not independently replace services.

NSH Mode A uses a process-owned read-only loopback snapshot when the native parent negotiates `surfaceV2`. Closing the last view or losing the parent disarms the listener. A new connection binds a fresh document to its Host port. Ordinary Web stays on the Host snapshot and Electron keeps its packaged scheme. See [Mode A](../api/host.en.md#mode-a-management-windows).

For one-time space retirement, stop authenticated Hosts with `ifIdle`. Verify original receipts, generation-bound clean exit and project cleanup. Keep named Host and project locks in place through copy and verification. Archive `~/Library/Application Support/AReaL Harness Spaces` (Linux `~/.local/share/areal-spaces`) and `~/.areal/spaces` as private numbered files under `~/.areal/spaces-backup-*`. Verify both source and backup against the manifest, seal old Host locks (0400) and publication directories (0500), then atomically rename `active.json` for archival. A busy lock, managed service or missing proof blocks the cutover.

Only for a previous space, cutover may handle an `admissionUnknown` stop with a missing operation file when the same generation’s descriptor and active run record identify a dead PID. It takes the original locks and checks the socket, project cleanup and update state. The manifest records the offline decision in `abandonedHosts`. After verifying the backup, cutover renames the descriptor to `abandoned-host.json` and preserves the raw receipts and unknown outcome.

The default home normally requires proof of clean exit. If an older detached Host refused an `ifIdle` stop and then died, offline cutover requires the original refusal to identify a superseded dispatch. It verifies the matching descriptor and run record, dead PID, sockets, exclusive locks, update and scheduling state, and every unsettled operation. The lifecycle reference must be absent or match that refusal exactly. Cutover repeats the checks after backup and records dispatches and successor generations in `abandonedHosts[].dispatches`. It leaves the default descriptor and original receipts in place, without starting a scheduler or recording a clean exit.

Only Unix sockets that explicitly refuse connections qualify for `skippedDeadSockets`. The `excludedCaches` list gives paths and byte counts for staged application bundles keyed by digest and disposable browser partition caches in previous spaces. Only excluded application bundles may contain relative symlinks. Each resolved path component and the final target must remain inside the bundle. Only the link length counts. Archived data cannot contain symlinks. Persistent browser data, runtime selection records, unknown directories and files under the long space root retain individual backup and integrity checks.

## Cross-generation stops and offline repair

During transition the launcher holds `start.lock`, acquires and verifies `service.lock` before dispatch and passes the same open file description to the project service and Runtime. User tools do not inherit it. Workspace authors use an exclusive lock on a persistent `claim.lock`. After a crash the next caller checks the inode, overlapping paths and author identity.

Clients negotiating `lifecycleV2` receive the current `livePhase` and `observationGeneration` separately from the original `operationOutcome`. The `blocksLifecycle` flag applies only to the specified `blockScope`. An old Remote reference fences conflicting Remote changes. Before each stop dispatch the Host records the project, service, generation, child request ID, strategy, dispatch phase and verified reply. Preparation and Relay have separate evidence. Recovery queries the exact original tuple without replay. Unresolved historical results remain `unknown_historical`.

A fresh stop verifies and holds the registered startup, service, Store and Relay writer locks and excludes active credential helpers. With continuous launch exclusion, missing historical cleanup files or a deleted checkout alone cannot veto a fresh stop. A missing checkout appears in `workspaceUnavailable` and automatic wake is suspended. An older launcher with a granted dispatch and no continuous exclusion proof still requires the earlier retirement checks. Pending dispatches from the current generation still block shutdown.

`host/inventory-manifest.json` records device and inode pairs for roots and locks, registration digests and managed stop state. Publication retains both versions and the stricter stop latch and verifies an independent generation digest. Missing or stale evidence, changed identities or an incomplete inventory yield `inventoryUnverifiable`. Restore the trusted directories and original locks before proceeding.

- `areal host status --offline [--request-id UUID]` reads original receipts, lock state and repair digests without starting Host or connecting to SQLite.
- `areal host repair --scope db|browser-grants|endpoint --expect SHA256 --confirm` requires exclusive ownership and rechecks the digest. Repair preserves the originals. A database reset also preserves the WAL, SHM and rollback journal and suppresses automatic scheduling for existing projects. Inspect the returned backup directory before restoring tasks.

## Deliverables

1. Electron calls `areal host ensure-running --json` to check service ownership and attaches to a compatible authenticated Host. Only confirmed absence permits a detached launch. Window close keeps the app available. Ordinary quit releases local resources and connections. Other clients, running turns, schedules and Remote can continue on the same generation.
2. Navigation, stopped-project history, and redacted model catalogs do not wait for execution initialization. Live sessions still read Core; persisted reads do not claim live execution state. Before a write, release the persisted reader lease and activate the target through existing authorization.
3. Allow project hibernation after fifteen continuous idle minutes. Core atomically confirms idleness; Host settles the stop receipt against the original generation. Hibernation preserves user scheduling intent. Future schedules retain only Host, which wakes Core ahead of the published next occurrence; Core retains trigger admission and deduplication. A standalone Host can reclaim idle projects after its final client releases and background demand ends. Enabled Remote or local Relay, managed service ownership, future schedules and unknown demand prevent release even without peers. Host checks admission again under the stop gate after scanning. Changes abort release. No replacement process starts.
4. Move workbench methods, consumers, and persistent responsibilities to existing Host/Core owners, deleting each old implementation after its callers switch. Native capabilities stay in Main. Workbench retirement is incomplete while supported domains still depend on it.

## Persisted state and invariants map

Before editing `clients/gui/packages/client/src/node/host-client.ts`, `clients/gui/app/src/core/service-client.cjs`, or `core/host/src/service_run.rs`, check ownership, lock order, and cross-language anchors below:

| Persisted file | Write owner | Purpose and core invariants |
| --- | --- | --- |
| `host/lifecycle.json`, `host/lifecycle/<requestId>.json` | Rust `core/host/src/lifecycle` | The separate `lifecycle.lock` serializes active and retired request references. Only Host owns receipts, SQLite and Vault. |
| `host/stop.json` | Host `server.rs` | Current Host stop receipt. Recovery reads the durable operation by its original request ID and checks the Host identity and generation. |
| `host/service-run.json` | Host `service_run.rs` | `lastCleanExitHostId` and `lastCleanExitGeneration` must bind to the same generation. An earlier generation's `clean` exit never proves the current generation exited cleanly. Only explicit unmanaged startup can recover a corrupt record. While holding `host.lock`, the Host confirms that no system service is installed and no stop or handoff remains pending, then backs up the original bytes and records `exitProof:"unknown"`. |

- **Cross-language parity anchors**:
  - Private file reads: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, regular file + owner + `0600` mode, 256 KiB cap (Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `privateJson`).
  - Settled refusal: `state === "blocked"` with empty `projects` requires `hostBlocked === true` or `preparationInterrupted === true` (Rust `areal_host::settled_refusal`).
  - Shared contract vectors: [host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json), verified by both Rust `core/host/tests/lifecycle_contract_vectors.rs` and GUI `clients/gui/scripts/desktop-owner.test.cjs`.

After acquiring `host.lock`, a standalone Host releases an earlier generation’s global stop intent only when the pointer matches the original operation for the same Host. A missing or corrupt operation keeps the pointer in place and blocks activation and new stops. After detaching the pointer, the Host reconciles dispatch records and matching service receipts without replaying stops. Unconfirmed targets remain fenced until settlement or proof that a service managed by the same Host has stopped or changed generation. A current-generation stop continues to block activation.

After source registration, Main keeps one authenticated Unix socket for `desktop.core.subscribe`. The subscription carries `host.notice` and `host.networkSettings`. Losing it invalidates the attachment and closes its outstanding RPCs. Each native request opens a separate socket, checks the original Host identity and generation, uses the attachment ID and closes on completion. A lost reply never triggers a second submission. Renderer reads the workbench over its own Host WebSocket.

Host handles `browser_v1` and `areal/browser/prepare` internally. Unsupported tools fail immediately. The v1 wire still accepts a late `desktop.core.callback` for a valid attachment and reports `received: false`. An older client can explicitly acquire a Core lease, which expires with its original attachment.

Main runs the following asynchronous commands at startup, transport loss and explicit lifecycle actions. It never polls the CLI. After an app swap the new CLI negotiates the running Host’s v1 `hello` version and capabilities and uses the previous release’s control methods, including `host.stopState`, `host.updateStatus`, `host.release`, `host.stop` and `host.operation`.

- `areal host ensure-running --json` verifies the runtime and attachment state. Only confirmed absence permits a detached launch. The result identifies the authorized connection target.
- `areal host status --json [--request-id UUID]` reports identity, activity, admission and the original operation or blocker when available.
- `areal host settle --json --intent quit-interface|stop-host|prepare-install [--strategy if-idle|cancel] [--request-id UUID] [--timeout-ms N]` defaults to idle admission. Quit releases this client and can arm idle reclamation. Installation checks active work before an in-bundle stop and permits a verified external runtime to continue subject to both package scans. Only an explicitly confirmed stop or restart may request cancellation.

For `prepare-install`, `--check-only` checks the authenticated generation, available activity and stop state, and staged metadata within the desktop’s four-second probe. With no socket, a busy `host.lock` blocks installation. If the older Host lacks `activity`, status returns `null` and an in-bundle stop still requires Host-side `ifIdle` admission. The handoff adds `--verify-runtime` to check staged files, signatures and the executable before the two package scans. Neither probe retires a pending request. Without a request ID, `host status` authenticates the live Host first and reads older intents in memory without taking the lifecycle write lock. If the history cannot be verified, `warnings[].source` identifies the affected evidence. An authenticated `live:true` can accompany `outcome:"UNKNOWN"` and `settled:false`. A request ID or an installation check still requires the original intent checks. These probes release `lifecycle.lock` after import and before contacting Host.

Rust rechecks the canonical home, `hostId` and `generation` after confirmation. Before a stop or restart it persists the request ID, target, intent, strategy and process instance under `host/lifecycle.json`. A restart binds the prepare and apply IDs to the target version and digest. Rust records `apply` before sending it. A request still in `prepare` with no apply receipt settles as refused when the matching preparation was prepared or blocked. If the preparation receipt is missing, refusal requires an attachable original generation, an authenticated successor or exclusive offline ownership. A change of intent or strategy requires a new request ID. The CLI imports an older profile’s `host-intents.json` once and removes it only after the references are durable. Desktop never writes it again.

Recovery queries only the original receipts. A live Host serves them over the authenticated socket. Offline reads require exclusive ownership of the named `host.lock` and use only Host operation files. Missing proof, disconnect or timeout leaves the outcome `UNKNOWN` and never authorizes a repeated write. Project and Relay settlement still require proof of the original generation’s clean exit and lock release. A controlled `exec` may retain the PID and requires an authenticated successor with the expected version and digest. Before releasing the lock, Host records clean exit in the original stop operation so later generations cannot overwrite that evidence.

A preparation or a refusal before stop dispatch leaves no stop reservation. The next startup clears the pointer. An interrupted controlled launch must revalidate the original stop and its clean exit, match the same staged target and acquire the named lock before completing the original apply.

Installation records `clientQuitPrepared`, `packageUsersReleased` and `hostStopped` separately. An external staged Host may continue active work after inventory, signature, digest, executable and late-loaded assets are verified and no other process uses the old bundle. In-bundle runtimes must stop safely. Unknown paths and other profiles using the bundle defer installation. A native handoff timeout never authorizes another install attempt. For ambiguous macOS process names, Main uses the bundled CLI to query kernel executable paths. For deleted executables, it checks the corresponding text mappings.

If binary verification fails, Main enters Repair Mode before attaching. It applies the local network policy before allowing updates. Retry launches a fresh process. In Repair Mode or after a failed transport probe, installation detaches locally without claiming a Host stop. Both package scans remain mandatory, before native preparation and before handoff. When the CLI cannot be used, macOS supplies executable paths through the same kernel API. Unknown ownership still blocks installation.

Ordinary quit and explicit stop share a four-second budget across draft approval, window settlement and backend cleanup. Native confirmations and the unsaved settings dialog pause the clock while awaiting a choice. Saving resumes the clock. An unresponsive window still triggers native confirmation. Waiting renews the budget for the same attempt. Forced exit only detaches this desktop and may discard unsaved changes.

## Blocked explicit stop

NSH uses optional `stopDiagnosticsV1` to distinguish active work, unresolved startup, missing cleanup proof, pending global stop and unknown legacy blockers. Manual retry uses `ifIdle`. NSH verifies the original stop receipt, process exit and lease release before connecting to a new generation and resubscribing without replaying prompts.

Desktop negotiates `stopBlockersV1` to identify the operation that prevented a stop. Advanced Diagnostics retains both request IDs across settings and notice dismissal. Rust checks `host.operation` using `blockerRequestId` and verifies the project, method and original generation. Missing or mismatched receipts leave the outcome unknown. Inspection never resubmits the operation or treats its settlement as a successful quit.

Automatic restoration skips hidden projects and unavailable workspace directories. Explicit selection and Back or Forward navigation retain access to persisted history. Manually stopped projects keep their explicit reconnect action.

## Acceptance

Upgrade checks cover interrupted recovery, lost responses, changed successor builds, and lock release. Read checks cover unavailable execution and stopped projects. Hibernation checks cover busy and unknown states, schedules, generation changes, and reactivation. Business paths assert authoritative receipts and client results. Process tests use isolated directories and never take over installed user data.
