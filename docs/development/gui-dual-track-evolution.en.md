[中文](gui-dual-track-evolution.md) | **English**

# GUI Experience Upgrade & Dual-Track Parallel Evolution Plan (Stage 0–3)

This document defines the incremental evolution plan for the AReaL-Harness desktop client: keeping **macOS as the primary desktop target**, running **Electron incremental experience upgrades** as the 1–6 month main delivery track while exploring **NSH** and consolidating a **shared pure-Rust client state machine** in parallel across physically isolated tracks.

## 1. Context & Stage 0 Measured Baselines

### 1.1 Current `clients/gui` Production Footprint

Production code under `clients/gui` totals approximately **249k LOC** (excluding unit tests). The core conversation loop accounts for only **~18% (~44.8k LOC)**; the remaining footprint is spread across:

- Design system, UI primitives, internal previews, and global CSS (`packages/ui-web`, `renderer/src/design-system`, 5,945-line `workbench.css`): ~39.8k LOC
- TypeScript/CJS protocol clients, contract validators, and recovery glue (`desktop-contract`, `host-*`, `state/`, `resilience/`): ~35.6k LOC
- Embedded browser and automation (`app/src/core/preview-native`, `packages/browser-automation`, `packages/browser-data`): ~23.9k LOC
- Settings & Plugin Center (`renderer/src/settings/`): ~22.8k LOC
- Task Center, Workgroups/Agents, and Trajectory inspection (`TaskCenter`, `trajectory/`): ~18.4k LOC
- Bots workspace (`renderer/src/bots/`, `host-bots.ts`): ~14.1k LOC
- Generated protocol/transport files and bilingual i18n dictionaries (`generated/`, `i18n/messages/`): ~25.9k LOC
- Developer workspace tools and Electron shell modules: ~23.7k LOC

### 1.2 Host Streaming Baseline (Cross-Framework Bottleneck Attribution)

Using the new `conversation_streaming_long_item_budget_and_patch_correctness` benchmark test in `core/host/src/conversation_read.rs` (200 incremental streaming steps growing an active assistant message with fenced code, Markdown table, and inline math alongside 32 KiB of unchanged history) on Apple Silicon macOS:

| Target Active Body | Steps | Ideal Pure Delta Bytes | Actual Serialized `session.updated` Patch Bytes | Amplification | Total `difference()` Time (200 steps) | Single-step `difference()` p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 KiB | 200 | 4,000 B | 483,341 B | **120.8x** | 7.96 ms | 80 µs |
| 16 KiB | 200 | 16,200 B | 1,798,607 B | **111.0x** | 6.14 ms | 55 µs |
| 64 KiB | 200 | 65,400 B | 7,102,812 B | **108.6x** | 7.46 ms | 68 µs |

**Stage 1 measured improvement (`conversationTextAppendV1` shipped)**: Added capability-negotiated incremental text-append patches across `schemas/areal-host-protocol-v1.json`, `core/host/src/conversation_read.rs`, `clients/client-core`, and `@areal/client` (emitting `{ id, textAppend }` only when an existing item's sole change is appending a UTF-8 suffix to `text`, and automatically falling back to full `{ id, value }` for legacy clients or non-append mutations). Same 200-step benchmark before vs. after:

| Target Active Body | Ideal Pure Delta | Legacy Full Item (Amp.) | `conversationTextAppendV1` (Amp.) | Wire Reduction | Single-step `difference()` p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 KiB | 4,000 B | 483,341 B (120.8x) | 48,383 B (12.1x) | **-90.0%** | 39 µs |
| 16 KiB | 16,200 B | 1,798,607 B (111.0x) | 61,470 B (3.8x) | **-96.6%** | 24 µs |
| 64 KiB | 65,400 B | 7,102,812 B (108.6x) | 114,248 B (1.7x) | **-98.4%** | 60 µs |

### 1.3 Electron Hotspots & Blocking Freeze Ratchet

- **Rendering hotspot & Stage 1 fix**: Although `clients/gui/renderer/src/Messages.tsx` already wraps turns in `MemoTurn`, `turnContextStamp` in `conversationTurns.ts` previously serialized volatile streaming thread metadata (`updatedAt`, `preview`, `activity`, `desktop.promptPrediction`), invalidating every historical `MemoTurn` on every streaming token. Stage 1 strips those volatile fields with regression tests; subsequent work targets viewport virtualization and `Streamdown` block-level isolation.
- **Product subtraction slice (Bots / Trajectory decoupling)**: Removed eager startup `preloadBotsWorkspace()` in `App.tsx` (now loaded strictly on demand) and added lazy standalone surface routing (`?surface=bots`, `?surface=trajectory&projectId=...&threadId=...`) via `StandaloneSurface` with zero default-boot overhead.
- **Stylesheet freeze & dead-CSS pruning**: Established the **blocking `workbenchCssLines` ratchet** in `clients/gui/scripts/gui-health.mjs` and `clients/gui/health-baseline.json` (initial baseline `5945`, direction `down`, excluded from advisory `scaleMetrics`). In Stage 2, pruned 55 verified zero-reference CSS blocks, shrinking `workbench.css` from **`5,945` to `5,603` lines (-342 lines / -5.8%)** and ratcheting the blocking baseline down to `5603`.
- **Offscreen turn virtualization & `design-system` isolation**: Added Chromium-native `[content-visibility:auto] [contain-intrinsic-size:auto_240px]` for settled historical turns via `turnVisibility.ts` + `Messages.tsx` (skipping offscreen layout/paint while preserving Cmd+F and scroll anchoring), and added `renderer-design-system-isolation` to `schemas/architecture-manifest.json` so dev-only `renderer/src/design-system/` previews cannot leak into production renderer bundles.

---

## 2. Four Physically Isolated Parallel Tracks

| Track | Goal | Primary Directory Ownership (Conflict-Free) |
| --- | --- | --- |
| **Track 1: Shared Foundation & Baselines** | Host incremental streaming + shared pure-Rust `clients/client-core` + architecture dependency gates | `core/host/src/conversation_read.rs`, `clients/client-core/`, `scripts/check-architecture.py`, `schemas/architecture-manifest.json` |
| **Track 2: Electron Core Experience** | Conversation rendering performance surgery + high-frequency path consolidation onto `@areal/ui-web` with micro-motion polish | `clients/gui/renderer/src/Messages.tsx`, `Composer*`, `app-shell/`, `packages/ui-web/`, `workbench.css` (delete-only) |
| **Track 3: Product Subtraction & Decoupling** | Extract Bots & Trajectory audit into standalone web/entry surfaces; isolate internal `design-system` preview; split monolith files; narrow `browser_v1` interfaces | `clients/gui/renderer/src/bots/`, `trajectory/`, `design-system/`, `settings/PluginCenter*`, `TaskCenter*`, `packages/browser-automation/`, `app/src/core/preview-native/` |
| **Track 4: NSH macOS Exploration** | Experimental `clients/nsh/` workspace (`app-shell / ui-kit / features/chat`) connected to real Host & `clients/client-core` | `clients/nsh/` (excluded from default release CI; zero edits to `clients/gui/`) |

---

## 3. Core Architecture Cut Planes (Established in Stage 0)

### 3.1 Shared Pure-Rust Client Core (`clients/client-core`)

- **Scope**: Pure Rust with zero OS/I/O dependencies (`areal-protocol`, `serde`, `serde_json`, `thiserror` only), cleanly portable to native (`nshm` / mobile NSH clients) and `wasm32`.
- **Verified vertical slice**: Subscription connection/generation/sequence guards, incremental patch application with exact `ChangedItem` output, pagination `snapshotId`/monotonic cursor guards, and persistent submission ledger with restart-safe `UNKNOWN` read-only receipt reconciliation (zero automatic resend; draft-revision guard preventing clobber of later user edits).
- **Alignment with external NSH mobile client modules**:
  - `client.rs` (subscription, submit, state tracking) → converge onto `clients/client-core`;
  - `wire.rs` (protocol framing & event routing) → align with `core/protocol` and `schemas/areal-host-protocol-v1.json`;
  - `pairing.rs` / `cache.rs` (Noise pairing, Keychain keys, local cache) → remain in platform transport/storage adapters outside `client-core`.

### 3.2 Product Subtraction Cut Planes (Stage 1)

1. **Internal Design Preview (`renderer/src/design-system/`, 11.9k LOC)**: Isolate as a dev-only tool entrypoint outside main application source paths.
2. **Bots Workspace (~17k LOC) & Trajectory Audit (~5k LOC)**: Extract out of the desktop main shell into standalone web/entry surfaces, leaving lightweight navigation links in the desktop shell while preserving Host authority and grant contracts.
3. **Shared Editor Shell + Separated Workflows**: Share editor primitives and `SessionCapabilities` (visibility & disabled reasons only) while keeping distinct submission/recovery workflows for existing threads, new drafts, Cloud, and SideChat V1/V2.

### 3.3 Embedded Browser `browser_v1` Boundary (Mode B Preparation)

- **Electron track**: Keep existing `WebContentsView` embedded browser untouched for main desktop users.
- **Interface narrowing & Mode B**: Split `packages/browser-automation/host-tool` + `app/src/core/native-browser-tools.ts` cleanly into tool control (lease, prepare/execute/cancel, callback ownership) vs. presentation/takeover. Future independent browser service and NSH desktop adopt **Mode B**: an independent controlled Chromium process with an optional lightweight live preview in the right pane and one-click takeover popping/docking the real Chrome window. Any switch requires dedicated verification of post-approval user preemption, focus loss during drag, stale callback after page generation change, and document grant revocation on close.

### 3.4 NSH Experimental Workspace & Host Integration Guardrails

- `clients/nsh/` connects strictly as an **ordinary Host WebSocket protocol client** and must never call `frontend.subscribe` or spoof the Electron native frontend `source` (preventing `COMMAND_CONFLICT` in `core/host/src/workbench_frontend.rs`); Electron retains the Host lifecycle pipe and native tools.
- Toolchain isolation: the root `rust-toolchain.toml` pins `rustc 1.94.0`, while `nsh 0.8.1` (`98b97b1`) requires `rustc >= 1.97`; `clients/nsh/rust-toolchain.toml` (`channel = "stable"`) and an isolated `[workspace]` keep the experimental crate decoupled from the main build.
- Added `nsh-ui-kit-isolation` and `nsh-feature-isolation` rules in `schemas/architecture-manifest.json` to block reverse imports into shell wiring, transports, Electron, or `core/host`.

---

## 4. Milestones & W6 Three-Vote Go/No-Go Gate

- **W2 (Stage 0 complete)**: Quantified Host 4/16/64 KiB streaming baseline, 7 boundary tests passing in `clients/client-core`, blocking `workbenchCssLines` ratchet in `gui-health`, and `clients/nsh/` passing `nsh check` and `nsh test`.
- **W4 (Stage 1 milestone — initial vertical slice landed)**:
  - Track 1: End-to-end `conversationTextAppendV1` across schema, Host, `areal-client-core`, and `@areal/client` (**98.4%** wire byte reduction at 64 KiB);
  - Track 2: Eliminated streaming `MemoTurn` cache invalidation in `turnContextStamp`;
  - Track 3: Removed eager Bots startup preloading and added lazy standalone surface routing (`?surface=bots` / `?surface=trajectory`);
  - Track 4: Upgraded `clients/nsh/` with `conversationTextAppendV1`, read-only local Host descriptor probing, split-pane layout state, and multi-line Composer IME composition guards (4/4 headless `nsh test` passing including 200-step 64 KiB `textAppend` streaming; live-window 120Hz scroll and OS Chinese IME verification remain gated for Stage 2 hardware acceptance).
- **W6 (Stage 2 all five parallel work packages integrated + Mac sign-off checklist)**:
  1. **NSH Desktop Vote (`nsh 0.8.1 / 98b97b1` + real isolated Host E2E)**:
     - Proven automatically: 8/8 headless tests passing (including **1,500-turn install + 200-step 64 KiB `textAppend` streaming in 14–27 ms total**, cross-thread/restart UNKNOWN ledger persistence & auto-resubscribe, and interactive UI smoke actions); `nsh.json` grants `"application": true` and action buttons wrap cleanly so real macOS AppKit dev launches without capability warnings; `clients/nsh/verification/local-host-e2e.mjs` connects as an ordinary WebSocket client to a **real isolated Host + Core**, negotiates `conversationTextAppendV1`, syncs `shell.subscribe`/`shell.updated`, opens sessions, applies real `textAppend` streaming, drops a real `session.send` reply, and verifies `command.read` receipt recovery on a fresh connection with exactly one model submission (never calling `frontend.subscribe`).
     - Remaining for real macOS hardware sign-off (Section 5): live-window 120Hz streaming/resize frame pacing, OS Chinese IME typing, and memory peak comparison against the upgraded Electron scorecard below.
  2. **Rust Client Core Vote (`clients/client-core` 10/10 + upgraded graph gate + Mobile alignment)**:
     - Proven automatically: pure-Rust `ShellState` and atomic zero-clone `apply_conversation_patch_in_place` cut 1,500-turn streaming p95 from **3,882 µs down to 3 µs (~1,294x faster)**; `scripts/check-architecture.py` now parses multiline TS/JS imports/re-exports/literal `import()`/`require()` plus offline `cargo metadata` crate dependencies (8 rules green, enforcing `areal-client-core`'s 4-dep allowlist and `std::net`/`fs`/`process` ban with negative tests); file-by-file mobile adoption checklist lives in [Mobile Alignment Checklist](client-core-mobile-alignment.en.md).
  3. **Browser Mode B Vote (`@areal/browser-automation` real Chromium Sidecar 4/4 E2E)**:
     - Proven automatically: `modeBSidecar.ts` + `modeBControl.ts` launch real headless Chromium, capture 1280×720 PNG/JPEG viewport previews, and pass all 4 hard E2E scenarios (post-approval preemption, real `pointerup` release on focus loss during drag, real navigation page-generation fencing, immediate grant revocation on close with 6/6 tracked Chromium PIDs exited).
  4. **Upgraded Electron Scorecard (1,286/1,286 unit tests + real Electron 44.9.3 BrowserWindow benchmarks)**:
     - Architecture & rendering: `streamingFrameCoalescer` wired into React's `services.onState` path (25 burst streaming patches coalesced to 1 notification with immediate terminal/switch flush); settled historical turns use offscreen `content-visibility: auto` (`turnVisibility.ts` + `Messages.tsx`); 55 dead `workbench.css` blocks pruned (`5,945 -> 5,603` lines, **-342 lines**) with ratcheted baseline; **all five major monoliths decomposed cleanly**—`PluginCenter.tsx` (**2,752 → 387 lines**), `TaskCenter.tsx` (**2,361 → 453 lines**), `Messages.tsx` (**1,952 → 515 lines**), `Composer.tsx` (**1,819 → 517 lines**), and `DraftComposer.tsx` (**1,260 → 493 lines**), with every extracted module `< 460` lines and all existing tests, UNKNOWN receipt invariants, and a11y parity green; Bots kept lazy-embedded (no startup preload) alongside `?surface=bots`; `renderer-design-system-isolation` rule and `start.mjs` missing-`renderer/dist` fail-fast guard enforced.
     - Real visible Electron 44.9.3 + Host + Core measurements (isolated repeat run): 1,500-turn (12.3 MB history) cold open **P50 67.3 ms / P95 71.4 ms / Max 71.7 ms**, cached **P50 48.4 ms / P95 52.8 ms**; 64 KiB 200-step streaming total WS payload **214.7 KB** (0.105 ms replay parse), renderer working set **401–508 MiB** / JS heap **33–59 MiB**.

---

## 5. Stage 2 macOS Real-Hardware Acceptance Checklist (W6 Final Decision)

Automated tests prove Host delta compression, zero-clone 1,500-turn Rust patch application, Browser Mode B's 4-scenario control plane, and `nsh 0.8.1` headless behavior. Run these 3 live-window checks on real macOS hardware to finalize the W6 votes:

1. **NSH 0.8.1 Live Window & OS Chinese IME Check**:
   - Command: `cd clients/nsh && nsh dev .`
   - Expected: native macOS window opens cleanly, sidebar resizing stays smooth inside `[180px, 420px]`, macOS Pinyin IME Enter during composition never sends prematurely, Esc cancels only composition, and committed CJK text drops zero characters.
2. **Upgraded Electron Standalone Surfaces & Long-Thread Streaming Check**:
   - Command: launch `clients/gui` in an isolated user-data directory, open `?surface=bots` and `?surface=trajectory&projectId=<id>&threadId=<id>`, and stream a long response in a 1,000+ turn thread.
   - Expected: default startup does not load the Bots bundle; standalone surfaces render and exit cleanly; historical turns do not stutter during streaming.
3. **Browser Mode B Live Chrome Takeover Check (once wired to sidecar runtime)**:
   - Expected: human takeover after approval blocks late agent clicks; `Cmd+Tab` focus loss during drag releases pointer state cleanly; closing the tab revokes file/document grants immediately.
