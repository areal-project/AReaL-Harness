[中文](backend-lifecycle.md) | **English**

# Backend lifecycle convergence

This document defines the target and acceptance boundaries. Implementation and behavioral validation determine which capabilities are available.

## Ownership

Host is the only client entry and owns project registration, activation, and cross-project configuration. Core retains execution, Store, and business receipt authority; the project service proves child exit and resource release. Clients keep projections and unsent input. One upgrade coordinator handles short downtime for the backend set; business views do not independently replace services.

NSH Mode A uses a process-owned read-only loopback snapshot when the native parent negotiates `surfaceV2`. Closing the last view or losing the parent disarms the listener. A new connection binds a fresh document to its Host port. Ordinary Web stays on the Host snapshot and Electron keeps its packaged scheme. See [Mode A](../api/host.en.md#mode-a-management-windows).

## Deliverables

1. Electron Main starts its child with `areal host run --desktop-owner <appRunId> --desktop-generation <generation>` and owns the lifetime pipe writer. Main checks the authenticated appRunId, PID and generation. When a standalone Host is running, Main requests `ifIdle` against the observed generation. Canceling its active work requires confirmation for that generation. Closing the window keeps the Host alive. Quit, bundle replacement and update installation wait for stop settlement, process exit and lease release. Pipe EOF triggers cleanup when Main dies.
2. Navigation, stopped-project history, and redacted model catalogs do not wait for execution initialization. Live sessions still read Core; persisted reads do not claim live execution state. Before a write, release the persisted reader lease and activate the target through existing authorization.
3. Allow project hibernation after fifteen continuous idle minutes. Core atomically confirms idleness; Host settles the stop receipt against the original generation. Hibernation preserves user scheduling intent. Future schedules retain only Host, which wakes Core ahead of the published next occurrence; Core retains trigger admission and deduplication. A standalone Host can reclaim idle projects after its final client releases and background demand ends. Main stops its Desktop-owned Host during quit.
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

Desktop starts from its installed bundle and ignores obsolete stop intent, build caches and upgrade records left by previous versions. Projects, history and original Host operation receipts remain in their existing stores.

## Blocked desktop quit

NSH uses optional `stopDiagnosticsV1` to distinguish active work, unresolved startup, missing cleanup proof, pending global stop and unknown legacy blockers. Manual retry uses `ifIdle`. NSH verifies the original stop receipt, process exit and lease release before connecting to a new generation and resubscribing without replaying prompts.

Desktop negotiates `stopBlockersV1` to identify the operation that prevented a stop. Advanced Diagnostics retains both request IDs across settings and notice dismissal. Main checks `host.operation` using `blockerRequestId` and verifies the project, method and original generation. Missing or mismatched receipts leave the outcome unknown. Inspection never resubmits the operation or treats its settlement as a successful quit.

Automatic restoration skips hidden projects and unavailable workspace directories. Explicit selection and Back or Forward navigation retain access to persisted history. Manually stopped projects keep their explicit reconnect action.

## Acceptance

Upgrade checks cover interrupted recovery, lost responses, changed successor builds, and lock release. Read checks cover unavailable execution and stopped projects. Hibernation checks cover busy and unknown states, schedules, generation changes, and reactivation. Business paths assert authoritative receipts and client results. Process tests use isolated directories and never take over installed user data.
