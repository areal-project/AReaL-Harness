[中文](PRODUCT.md) | **English**

# AReaL Harness Product Context

<!-- impeccable:product-schema 1 -->

## Platform

web

The current design focus is the Electron + React desktop GUI. `web` is Impeccable's classification for that interface technology. Desktop windows, native views, and system interaction follow Electron and host-platform constraints. The Web client reuses what its own capabilities support. CLI and TUI are outside the GUI design-system scope.

## Users

The primary users are developers who use Agents for development and complex tool tasks. They work in project workspaces to submit tasks, add context, inspect execution, handle approvals, and review results.

## Product Purpose

AReaL Harness is a modular framework for tool execution and multi-Agent collaboration. Composable Core, an independent Runtime, persistent sessions, and multi-Agent collaboration help users advance long tasks that can be inspected and recovered.

Success means users understand the current task state, can intervene when needed, and can judge completion from actual results and verification evidence.

## Long-running tasks and recovery

Users can leave their desks while work continues. Closing a window (`⌘W`) and quitting normally (`⌘Q`) detach only this interface by default. Reopening shows progress on the original task. Only an explicit “Stop and Quit” or an installation or upgrade requiring shutdown starts a bounded drain. Check the original stop receipt, service exit, cleanup and lock release. Leave the outcome unknown if the deadline expires without confirmation. Before installing, also check whether the old package is still in use. See [ADR 0018](docs/adr/0018-detached-host-and-unified-vault.en.md).

- **Recover quietly when safe.** Restore the connection and task view silently only when both can be rebuilt safely. Never force a manual reconnect after a minute. If the connection identity, service generation or authorization changes, or a write is unconfirmed, explain the impact and offer a next step in plain language. Pair “Delivery hasn’t been confirmed” with “Check sending history”.
- **Verify before continuing.** Check the original receipt after disconnection. If evidence is missing, show “Outcome unknown” or “Execution interrupted”. Let users inspect the changes and continue in the original conversation once safe. Never claim success or silently replay a non-idempotent action. See [ADR 0010](docs/adr/0010-remote-command-recovery.en.md) and [ADR 0014](docs/adr/0014-conversation-pause-and-continue.en.md).
- **Interrupt only for a decision.** Keep routine work free of confirmation prompts. For irreversible actions, requests beyond existing authorization or choices that materially change the product outcome, list the options, consequences and a recommended choice with reasons.

## Positioning

The product organizes interaction, authoritative execution, and tool running across Clients → Host → Core → Runtime. Clients present tasks and controls. Host authenticates clients, routes requests and handles cross-project work. Core manages execution and history. Runtime owns tool execution, resource limits, and cleanup. Multi-Agent collaboration and long-task continuity build on these shared boundaries.

Electron, NSH (experimental macOS desktop and iOS, with the older Capacitor mobile shell deprecated), CLI/TUI and Remote Web / Relay share the Host protocol. On supported paths, users should see consistent progress, approvals, stopping and recovery across clients. Chromium-free NSH uses native interactions without having to reproduce browser rendering or component internals. See [ADR 0017](docs/adr/0017-one-protocol-one-ui.en.md).

Concrete contracts live in the [architecture documentation](docs/design/architecture.en.md). Capabilities and limits live in the [capabilities list](docs/features.en.md).

## Operating Context

- Users work in real project workspaces with conversations, files, diffs, terminals, model settings, and tools.
- A typical journey submits a task, follows progress, supplies input or handles approval, checks changes and verification, then continues or resumes the session.
- Development builds, installed packages, deterministic local models, and real providers have different verification boundaries. Success in one environment does not replace acceptance in another.
- Desktop GUI is the current design-system priority. The [design map](design/README.md) describes Remote Web and local Web wiring and reuse.

## Capabilities and Constraints

- Core and Runtime own execution and historical facts. Renderer presents interaction and does not run Agents or read saved credentials.
- Recovery uses authoritative snapshots. A submission whose admission is uncertain remains uncertain and is not replayed automatically. Show acceptance of a stop request separately from actual termination.
- The interface distinguishes running, approval, recovery, failure, and completion and exposes the relevant operation and evidence.
- Implementation, GUI integration, and real-path acceptance are separate claims. A UI preview is not proof of product capability.
- Current platform, release, model, and tool limits live in the [capabilities list](docs/features.en.md) and their contracts rather than being duplicated here.

## Brand Commitments

- Use the AReaL Harness product name and repository brand assets. The milk-tea mark is `docs/assets/milk-tea-logo.svg`.
- Codex App is the first desktop visual and interaction reference. Observations do not enlarge this product's capabilities or permissions.
- Reuse existing application and provider icons and the design system. Visual rules live in the [design map](design/README.md) and [GUI design entry](clients/gui/design-system/README.md).
- GUI copy is maintained in Simplified Chinese and English and remains clear, actionable, and faithful to execution facts.

## Evidence on Hand

- [README](README.en.md) for product overview, entry points, and existing brand assets.
- [Capabilities and boundaries](docs/features.en.md) for implemented capabilities and explicit limits.
- [Architecture](docs/design/architecture.en.md) for layering and ownership.
- [People and Agents](design/people-and-agents/README.md) for control, approval, delegation, handoff, and evidence semantics.
- [GUI design system](clients/gui/design-system/README.md) for production components, rules, and verification entry points. Preview evidence and real business acceptance remain separate.

## Product Principles

1. Organize information around the user's task so progress, intervention, and review are understandable.
2. Put execution facts first. Base states and recovery operations on authoritative history and receipts.
3. Keep long tasks and multi-Agent collaboration traceable and inspectable with clear user controls and approval entry points.
4. Reuse existing design and shared contracts, with rules maintained by their owners.
5. Judge completion through observable user journeys and verification evidence, with explicit environment boundaries.
