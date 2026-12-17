[中文](gui-verification-architecture.md) | **English**

# Systematic GUI Verification Architecture

This document defines the layered verification boundaries, single-source-of-truth topology, zero-Electron Web-first execution strategy, independent L4 review contract, and legacy script retirement bar for AReaL-Harness GUI. For runnable commands and test entries, see the [Testing Guide](../development/testing.en.md) and [Quality Design](../development/t3code-quality-design.en.md).

## 1. Core Principles

1. **Catch defects at the lowest observable boundary**: state machines, protocol contracts, and race conditions belong in L0/L1; shared workbench business journeys belong in L2 headless Chromium against real Host/Core without Electron; Electron (L3) is reserved for native windows, focus/IME, `WebContentsView`, SnapShots, Keychain, cross-process quit handoff, and signed package upgrades.
2. **Do not create a parallel registry**: extend the existing single sources of truth rather than adding another manual feature manifest; derive coverage gaps dynamically from manifests and execution evidence.
3. **Dual-view assertions and falsifiability**: every mutation asserts both user-visible UI state and authoritative Core/disk/model-outbound facts; before adopting a replacement path or retiring an old script, prove a targeted fault fails on the replacement path.
4. **Separate deterministic gates from exploratory critique**: L4 independent blind review uncovers UX and semantic issues that scripted assertions miss, but LLM scores never enter required CI merge gates; reproducible defects must be lowered into L1–L3 regressions or `ux-checks` rules.
5. **Honest scope reporting**: keep source builds, signed packages, deterministic local models, real providers, Web, Electron, and mobile coverage explicitly separated.

## 2. Single-Source-of-Truth Topology

| Owner | Authoritative Scope | Validation & Consumers |
|---|---|---|
| [Features](../features.en.md) and verification recipes (`.agents/skills/verify-areal-harness/features/*.md`) | User-facing capability commitments and operator recipes (preconditions, stable semantic handles, dual-view proof steps, gotchas) | `journey-manifest.json` links recipes and sub-feature anchors via `recipes`; `scripts/check-journeys.py` verifies tracked files, anchors, and single-path selection. |
| `clients/gui/scripts/journey-manifest.json` | Journey IDs, trigger paths, shared boundaries, declared `surfaces`, authorities, required checks, and `terminalFacts` | Preserves one business evidence runner per journey; `python3 scripts/check-journeys.py --coverage` dynamically computes the `Journey × Surface × Artifact` gap view and `linuxWebCoreEligible` status. |
| `clients/gui/scripts/test-manifest.json` and `scripts/ci-scope.py` | Executable `test:*` commands, platforms, true requirements, and diff-to-plan shard mapping | `clients/gui/scripts/support/manifest-requirements.mts` audits AST Electron launch signals against `requires` to reject missing or unused `electron` tags; `ci-scope.py` emits `web_core_matrix` for Linux headless real-Core shadow runs. |
| Runners and `scripts/verification-evidence.py` | Business facts, authoritative observations, screenshots, cleanup receipts, identity checks, and artifact SHA-256 hashes | Records `actualSurface`, `ownerMode` (`headless-gui-source` / `electron-desktop`), and explicit unverified gaps. |
| `clients/gui/packages/ui-web/skills/areal-ui-critique/SKILL.md` | L4 independent cognitive walkthrough and interaction-mechanics review contract | Consumes captured screenshots or zero-Electron isolated instances across Quick / Standard / Release tiers. |

## 3. Five-Layer Verification Stack

- **L0 Static Contracts & Hygiene (seconds)**: schema/IPC freeze, Design System token/copy/honesty lints, bundle budgets, bidirectional `test-manifest` + Electron requirement audit, and `check-journeys` path/recipe anchor checks.
- **L1 Headless Logic & Protocol Replay (seconds)**: Renderer projections and caches, Host Client contracts, deterministic Provider HTTP replay, virtual time and milestones (no fixed `sleep`).
- **L2 Shared Web Workbench Journeys & Component Browser Checks (primary regression layer)**:
  - Static component/visual audits (`test:design`, `test:ui-audit`, `test:conversation-reading`) run in Chromium without Core;
  - Shared business journeys (`test:web-journeys`, `test:ux-journeys`, `test:connection-recovery`, `test:queue`, `test:conversation-derivation`, `test:history`, `test:send-admission`, `test:content-reading`, `test:composer-predictions`, `test:task-catalog-cold`, `test:task-catalog-startup`, `test:model-selection-core`, `test:model-selection-defaults`, `test:conversation-continue`, `test:thread-schedules`, etc.) run via `launchWebWorkbench()` / `launchWebWorkbenchBrowser()` in `journey-fixture.mjs` (real `areal` Host + headless `GuiSourceSession` + Chromium, zero Electron). All seven suites that passed 10/10 consecutive `qualification: linux-web-core` runs on `main` (`test:queue`, `test:conversation-derivation`, `test:model-selection-core`, `test:model-selection-defaults`, `test:ux-journeys`, `test:connection-recovery`, `test:web-journeys`) have been promoted out of the macOS `smoke` shards into the required Linux `gui-web-core` gate, leaving macOS `smoke` at 3 balanced native-Electron shards while future candidates continue through `web_core_matrix` in `gui-web-core-shadow`;
  - `clients/gui/scripts/ux-checks.mjs` provides locale-, region-, entity-, DOM-instance-, and action-start-scoped UX probes with auditable exemptions.
- **L3 Native Shell, Fault Injection & Bounded Exploration**: keeps truly desktop-native Electron tests and signed-package/upgrade/legacy-data acceptance; extends `connection-recovery-explore.mjs` (seeded bounded sequences, same-failure shrinking, data-only replay) to high-risk state machines; gates Mobile once controlled source and build artifacts are located, never substituting narrow Chromium for device verification; at release candidate time, `make release-acceptance-summary` (`scripts/release-acceptance-summary.py`) aggregates source, Linux shadow qualification, signed `.app`, upgrade/recovery, isolated legacy data, sanitized real-provider, L4 Release critique, and mobile evidence under a single candidate revision and artifact SHA while keeping missing items strictly `unverified`.
- **L4 Independent Agentic Evaluator (non-CI-blocking)**: zero-context read-only subagent bounded by a 3-round cost cap and strict non-tampering rules, continuously lowering reproducible findings into L1–L3 regressions.

## 4. Legacy Script Retirement Bar & Outcome Metrics

An older Electron smoke script may be retired only when all four conditions hold:
1. Every unique assertion has a verified new owner (irreplaceable native assertions stay in Electron);
2. The same injected counterexample fails on the corresponding business assertion in the replacement path;
3. The happy path passes with complete cleanup receipts;
4. Measured time to first business failure or cumulative runner minutes actually improves.

Track four outcome metrics rather than raw test counts or Electron-tag ratios:
1. Recurrence count of escaped defects and the share of confirmed escapes backed by a regression that fails on the buggy implementation;
2. Time to first **business** failure feedback, cumulative runner minutes, and fixture startup share per journey;
3. Separate counts of first-run failures, environment blocks, and retry-only passes at a fixed source identity;
4. Effective evidence coverage across `Terminal Facts × Actual Surface × Candidate Artifact` for high-risk journeys.
