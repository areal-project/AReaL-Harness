[中文](backend-lifecycle.md) | **English**

# Backend lifecycle convergence

This document defines the target and acceptance boundaries. Implementation and behavioral validation determine which capabilities are available.

## Ownership

Host is the only client entry and owns project registration, activation, and cross-project configuration. Core retains execution, Store, and business receipt authority; the project service proves child exit and resource release. Clients keep projections and unsent input. One upgrade coordinator handles short downtime for the backend set; business views do not independently replace services.

## Deliverables

1. Persist the original upgrade identity, confirm release of the old backend, start the target build, and clear the handoff after health checks. Generate the application build digest during packaging; source development still checks actual inputs. Reconcile UNKNOWN through the original request only.
2. Navigation, stopped-project history, and redacted model catalogs do not wait for execution initialization. Live sessions still read Core; persisted reads do not claim live execution state. Before a write, release the persisted reader lease and activate the target through existing authorization.
3. Allow project hibernation after fifteen continuous idle minutes. Core atomically confirms idleness; Host settles the stop receipt against the original generation. Hibernation preserves user scheduling intent. Future schedules retain only Host, which wakes Core ahead of the published next occurrence; Core retains trigger admission and deduplication. An armed release reclaims idle projects immediately when no other clients or in-flight writes remain. GUI exit must not stop another client's resources or in-flight work. Host may exit without background demand; explicit stop differs from automatic hibernation.
4. Move workbench methods, consumers, and persistent responsibilities to existing Host/Core owners, deleting each old implementation after its callers switch. Native capabilities stay in Main. Workbench retirement is incomplete while supported domains still depend on it.

On macOS the packaged desktop calls `areal host handoff publish-snapshot` to publish the signed app in `runtime/bundles/` under the Host home. Publication stages on the destination volume, checks the copy's signature and Core, Relay and web inventories, then renames the directory atomically. Host, Core, Runtime and the credential helper use this physical snapshot. Electron continues monitoring the installed application.

Hosts advertising `idleHandoffV1` accept `host.handoffWait` and persist the target and publication order in the `waitingForIdle` phase of `host/desktop-upgrade.json`. A later publication may supersede a waiting target. Dispatch freezes the target and a separate `stopRequestId`. Only a positively proven idle refusal re-arms the wait. Partial or unknown stops reconcile the original request. The Host executes its successor after recording the original clean exit. The successor settles after scheduling and enabled remote endpoints become ready. With an older Host the GUI checks activity every 30 seconds.

## What users see during a version switch

A busy, connected instance keeps running its tasks without a global notification. Settings > General > App updates offers **Switch now**. It promises automatic switching only when the desktop projection reports `pending`, `kind: busy`, and `hostManaged: true`, confirming that the Host owns the persisted handoff. Older instances offer a manual switch after work finishes. Switching immediately with active tasks requires native confirmation covering all projects on the original instance, including terminal work. Keep running is the default.

Advanced diagnostics shows the Host generation, target build digest when available, and original request status. Persistent connection loss and failed switches offer recovery. An unresolved handoff directs the user to the original operation. Offline recovery confirms its `requestId` again if the record changes.

## Persisted state and invariants map

Before editing `clients/gui/packages/client/src/node/desktop-upgrade.ts`, `clients/gui/app/src/core/service-client.cjs`, `clients/gui/app/src/core/service-control.cjs`, or `core/host/src/service_run.rs`, check ownership, lock order, and cross-language anchors below:

| Persisted file | Write owner | Purpose and core invariants |
| --- | --- | --- |
| `host/desktop-upgrade.json` | Rust handoff coordinator (publish), Host `clear-offline-handoff` (locked clear) | Original upgrade handoff identity (`requestId`/`hostId`/`generation`/`phase`). Never perform an unlocked read-then-unlink; cleanup must acquire `desktop-upgrade.lock -> host.lock`, re-read, and match all three identifiers before removal. |
| `host/stop.json` | Host `server.rs` | Authoritative Host stop receipt. Desktop preflight reads local `stop.json` with a bounded nonblocking read (never full `host.status`, which can exceed the 1 MiB frame limit in `core/host/src/wire.rs`). `{}`/`null` or missing `hostId`/`generation`/`state` must block new handoff publication. |
| `host/service-run.json` | Host `service_run.rs` | Runtime state and clean-exit proof. `lastCleanExitHostId` and `lastCleanExitGeneration` must bind to the same generation; an earlier generation's `clean` exit never proves the current generation exited cleanly. |
| `host/desktop-build.json` | Desktop (previous format) | Active authenticated Host build fingerprint and `settledHandoff` proof. Both `generation` and `identity` must be non-empty strings; malformed JSON or `{}` must fail closed and preserve the file. |
| `profile/service-control.json` | Electron Main `service-control.cjs` | Version 4 preserves explicit stop intent, update references and the original desktop `stopHost` or `stopDesktop` requests. Earlier formats, duplicate operation IDs and invalid files block startup and retain their original bytes. Startup blocking and recovery projection share `classifyRecoveryState()` as a single precedence authority; explicit recovery binds to the displayed `recovery.requestId`. |

- **Cross-language parity anchors**:
  - Private file reads: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, regular file + owner + `0600` mode, 256 KiB cap (Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `readPrivateJson`).
  - Settled refusal: `state === "blocked"` with empty `projects` requires `hostBlocked === true` or `preparationInterrupted === true` (Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`).
  - Shared contract vectors: [host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json), verified by both Rust `core/host/tests/lifecycle_contract_vectors.rs` and GUI `clients/gui/scripts/desktop-upgrade.test.cjs`.

## Acceptance

Upgrade checks cover interrupted recovery, lost responses, changed successor builds, and lock release. Read checks cover unavailable execution and stopped projects. Hibernation checks cover busy and unknown states, schedules, generation changes, and reactivation. Business paths assert authoritative receipts and client results. Process tests use isolated directories and never take over installed user data.
