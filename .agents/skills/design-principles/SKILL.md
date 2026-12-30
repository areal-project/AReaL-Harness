---
name: design-principles
description: Architectural judgment for AReaL-Harness layer ownership, cross-surface capabilities, authoritative state projection, and narrow module boundaries.
---

# Design Principles

## Layer Ownership (`Runtime -> Core -> Host -> Clients`)

- **Runtime**: tool execution, OS sandbox isolation, and process cleanup.
- **Core**: single-project Thread/Turn/Task state and durable operation receipts.
- **Host**: single per-user owner for auth, vault credentials, cross-project state, and schedules.
- **Clients (Web / Electron / NSH / CLI / Mobile)**: project authoritative Host/Core state only.
- Placement test: if a capability must work in browser, CLI, mobile, Agent tools, or schedules, put it in Core/Host—never in Electron Main or a client-only store.
- Native OS capabilities without a web equivalent belong in the shell and must register desktop justification in `clients/gui/packages/workbench/client/desktop-contract/shell-capabilities.ts`.

## Cross-Surface Capability Discipline

1. **Contract first**: define request, response, and error codes in `schemas/areal-host-protocol-v1.json` across Rust and TypeScript together; negotiate new semantics via hello rather than breaking existing clients.
2. **One service method**: implement behavior once in Core/Host so UI, CLI, Agent tools, and schedules call the same authority.
3. **One UI over Host protocol**: share the React workbench across desktop and web without parallel business IPC channels.
4. **Reversible UX**: every entry path needs visible state, human-readable errors (no leaked internal codes), and a clean exit/undo path.
5. **Surface sweep**: note applicability across views, clients (desktop/web/mobile), connections (local/relay/remote multi-device), Agent tools, and schedules.

## Subtract-Before-Add & Boundary Discipline

- Delete obsolete paths before adding new ones; design deep modules with narrow seams.
- Keep failure classification, owner identity, and generation (`hostId`, `generation`, `requestId`, `viewId`) aligned across admission, recovery, and projection.
- Never build client-side intent WALs, dual stop ledgers, or error-text regexes to guess backend state.
