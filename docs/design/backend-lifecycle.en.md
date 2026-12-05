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

While an upgrade is deferred as `busy`, the GUI checks whole-Host activity every 30 seconds. Once every project is confirmed idle, it requests an `ifIdle` handoff bound to the original Host and generation. A busy refusal resumes observation. An unresolved or failed handoff requires explicit review.

## Persisted state and invariants map

Before editing `clients/gui/packages/client/node/desktop-upgrade.cjs`, `clients/gui/app/src/core/service-client.cjs`, `clients/gui/app/src/core/service-control.cjs`, or `core/host/src/service_run.rs`, check ownership, lock order, and cross-language anchors below:

| Persisted file | Write owner | Purpose and core invariants |
| --- | --- | --- |
| `host/desktop-upgrade.json` | Desktop `desktop-upgrade.cjs` (publish), Host `clear-offline-handoff` (locked clear) | Original upgrade handoff identity (`requestId`/`hostId`/`generation`/`phase`). Never perform an unlocked read-then-unlink; cleanup must acquire `desktop-upgrade.lock -> host.lock`, re-read, and match all three identifiers before removal. |
| `host/stop.json` | Host `server.rs` | Authoritative Host stop receipt. Desktop preflight reads local `stop.json` with a bounded nonblocking read (never full `host.status`, which can exceed the 1 MiB frame limit in `core/host/src/wire.rs`). `{}`/`null` or missing `hostId`/`generation`/`state` must block new handoff publication. |
| `host/service-run.json` | Host `service_run.rs` | Runtime state and clean-exit proof. `lastCleanExitHostId` and `lastCleanExitGeneration` must bind to the same generation; an earlier generation's `clean` exit never proves the current generation exited cleanly. |
| `host/desktop-build.json` | Desktop `desktop-upgrade.cjs` | Active authenticated Host build fingerprint and `settledHandoff` proof. Both `generation` and `identity` must be non-empty strings; malformed JSON or `{}` must fail closed and preserve the file. |
| `profile/service-control.json` | Electron Main `service-control.cjs` | Desktop-initiated `stopHost` / `stopDesktop` references. Startup blocking and recovery projection share `classifyRecoveryState()` as a single precedence authority; explicit recovery binds to the displayed `recovery.requestId`. |

- **Cross-language parity anchors**:
  - Private file reads: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, regular file + owner + `0600` mode, 256 KiB cap (Rust [storage.rs](../../core/local-service/src/storage.rs) ↔ JS `readPrivateJson`).
  - Settled refusal: `state === "blocked"` with empty `projects` requires `hostBlocked === true` or `preparationInterrupted === true` (Rust `areal_host::settled_refusal` ↔ JS `isSettledRefusal`).
  - Shared contract vectors: [host-lifecycle-contract-vectors.json](../../schemas/host-lifecycle-contract-vectors.json), verified by both Rust `core/host/tests/lifecycle_contract_vectors.rs` and GUI `clients/gui/scripts/desktop-upgrade.test.cjs`.

## Acceptance

Upgrade checks cover interrupted recovery, lost responses, changed successor builds, and lock release. Read checks cover unavailable execution and stopped projects. Hibernation checks cover busy and unknown states, schedules, generation changes, and reactivation. Business paths assert authoritative receipts and client results. Process tests use isolated directories and never take over installed user data.
