[中文](0016-shared-host.md) | **English**

# 0016: One shared Host per user; every client is a projection

Status: accepted target design, in progress. This supersedes the lifecycle ownership statements in [ADR 0008](0008-remote-host-ownership.en.md).

Electron checks service ownership first and attaches to a compatible authenticated Host. Only confirmed absence permits a detached launch. Window close keeps the app available. Ordinary quit releases local resources and connections. Other clients, running turns, schedules and Remote can continue on the same generation.

Main never takes over the lifetime of an existing Host. The menu identifies older Hosts bound to their original Main through fd 3 and `appRunId`. Losing that owner can stop the Host. Old clients can still request a takeover. A busy lock, authentication failure, changed parent or unknown state cannot authorize a launch.

One Rust Host per OS user owns the top of the project service supervision chain. CLI, TUI, GUI, Web, and the phone are clients; Core retains authority over Threads, Turns, Tasks, and execution receipts. A single owner avoids transitions between GUI-owned and background-owned lifecycles. Electron still owns native windows and desktop-only tools; the Host does not depend on GUI modules.

An old ownerless service cannot inherit an EOF pipe that was not passed at startup, so migration uses controlled restart. Active legacy services remain `legacyPending`. After idle drain or explicit cancellation, existing stop receipts, cleanup proofs, and released locks permit a fresh Host-owned generation. Editing registration metadata cannot claim adoption.

Project registration is independent of live-service discovery and Stores remain in place. Legacy GUI ID authorization and receipt mappings, the submission journal outside Store, and the single-writer switch belong to one migration transaction. Host supervision identity is separate from Remote Noise identity; distinct identities from legacy profiles require explicit conflict handling. Per-project stop returns partial results; UNKNOWN is queried, never replayed.

See the [Host API](../api/host.en.md) for the contract and the [implementation spec](../development/shared-host-spec.en.md) for stages and acceptance. Accepting this document does not establish runtime, device, or package acceptance.

Host also supervises the local Relay service. It reuses the existing Node server as a separate child, preserving the wire protocol and SQLite data rather than returning ownership to Electron Main. A controlled GUI package may supply the headless Node runtime, but the GUI process does not own its lifetime; distribution layouts without the components explicitly report the capability unavailable. A private parent channel and inherited lock constrain old-child exit and replacement startup. Normal Host stop includes Relay exit in the original stop receipt settlement.
