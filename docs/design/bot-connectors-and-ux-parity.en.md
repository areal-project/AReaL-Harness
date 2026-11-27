[中文](bot-connectors-and-ux-parity.md) | **English**

# Bot Unified Connected Services & Mobile UX Parity Design

> Status: Design proposal (for upcoming implementation on `feat/bot-gateway-redesign`). This document defines the contract, UX, and verification boundaries for porting the Remi mobile (`areal-pa`) and updated `bot-gateway` capabilities into AReaL Harness (Rust Host + Desktop GUI / Shared Web).

## 1. Background & Goals

Recent work in the Remi repository (`bot-gateway` and mobile `areal-pa`) introduced four platform upgrades:

1. **Unified Service Connectors & 0-Token Async Watches**: The backend consolidated legacy DingTalk-specific routes and external thread routes into a unified connector API (`/api/v1/oauth-connectors/{provider}`) and a unified tool-ops/watch ledger (`/api/v1/bots/{id}/tool-ops`). Alongside **DingTalk** and **Personal Computers (Devices)**, mobile now supports three additional account-level connectors: **AntCode**, **Arena**, and **Jiuzhou Deploy**.
2. **Server-Driven Structured Approval Cards**: `BotApproval` gained `actionKind` and `presentation`, allowing the server to supply provider labels, risk levels, warning banners, and structured summary fields instead of relying on fragile client-side keyword heuristics.
3. **User-Centric Copy & Three-Part Errors**: Client copy helpers strip internal jargon (`sandboxd`, `Codex`, `Arena`, raw tool names, and timeout/rate-limit/5xx traces) and add a calm elapsed-wait reassurance hint for long-running operations.
4. **Board Retirement**: Removed retired Board feature flags, attachment sync checkboxes, and Board hosting copy.

AReaL Harness Rust Host (`core/host/src/bots/`) and GUI (`clients/gui/renderer/src/bots/`) still target the retired DingTalk/threads routes and legacy approval heuristics. This design brings desktop GUI and shared web to full parity across all four areas while adhering to AReaL Harness layer boundaries, security allowlists, and the quiet-engineering-workbench aesthetic in [DESIGN.md](../../DESIGN.md).

### Non-Goals

- No dual-track fallback for retired `bot-gateway` routes in Rust Host or GUI (consistent with early-Beta single-implementation policy).
- No expansion of Electron's `areal-core:open-external` protocol allowlist (no `dingtalk://` custom scheme launching).
- No server-side changes to `bot-gateway`; this design targets the existing canonical `bot-gateway` API contract.

## 2. Confirmed Design Decisions

| Decision | Chosen Approach | Rationale & Constraints |
| --- | --- | --- |
| Porting Scope | **Full 4-part parity**: unified 4-service connectors & routes + structured approval cards + user-centric copy/errors + Board cleanup | Prevents protocol/UI drift and resolves broken legacy routes and jargon leaks in one coherent pass |
| Route Compatibility | **Direct cutover to unified contract, no dual-track** | Matches repository early-Beta policy; `bot-gateway` already removed legacy routes |
| Connected Services Visuals & Actions | **Single trailing control (`Connect` / `···` menu) + on-demand PAT form + bespoke SVG brand glyphs on semantic GUI surface tints** | Preserves mobile's calm action density and brand recognition while avoiding glossy iOS gradients or raw hex literals, passing `verify:design` |
| Cross-Surface Integration | **Full integration**: `BotInspectorPane` Boundaries shows new account-level connector status + quick jump; `BotProgressStrip` unifies DingTalk and Jiuzhou active watches; `BotApprovalInbox` filters dynamically by provider | Keeps authorization, watches, and approvals consistent across Chat, Inspector, Inbox, and Services |
| External Auth Link Security | **Strict HTTPS boundary** (identical across Desktop and Shared Web) | Jiuzhou BUC, AntCode PAT settings, and DingTalk web auth all use `https://`; open in default browser with copy-link/code fallback, zero extra Electron IPC attack surface |

## 3. Layer Ownership & Data Flow

Dependency direction remains `bot-gateway` ← **Rust Host** ← **GUI / Shared Web Renderer**, with desktop and web sharing the exact same Host protocol and Renderer components.

| Layer | Modules | Responsibilities | Explicitly Prohibited |
| --- | --- | --- | --- |
| Rust Host | `core/host/src/bots/store.rs`, `bots.rs`, `client.rs` | Strict path decoding & route allowlisting, origin-bound session auth injection, `commandId` idempotency, WS event relay (`connector.updated` / `tool_ops.updated`) | Persisting or logging external PATs, interpreting business rules |
| GUI Host Adapter | `clients/gui/renderer/src/host-bots.ts` | Typed Host RPC wrapper exposing unified connector & `tool-ops` methods while preserving `submissionUnknown` semantics | Direct `fetch` calls or holding raw session credentials |
| GUI State Layer | `useBotsWorkspace.ts` + connector controller module | State map for all 4 connectors, per-Bot `tool-ops` aggregation, `authEpoch` stale-response guards, WS event merging | Storing PATs in localStorage or persistent client caches |
| GUI Presentation | `BotServicesView.tsx`, `BotOAuthConnectorCard.tsx`, `BotServiceIcon.tsx`, `BotInspectorPane.tsx`, `BotProgressStrip.tsx`, `BotCards.tsx`, `BotApprovalInbox.tsx`, `BotMessages.tsx` | Render connector cards, boundaries, active watches, structured approvals, and humanized activity/error feedback | Hardcoded magic colors or exposing internal runtime jargon |

## 4. Host & Protocol Contract Changes

### 4.1 Rust Host Route Allowlist Migration

Update `is_allowed_route()` in `core/host/src/bots/store.rs` to replace legacy routes directly:

| Action | HTTP Method | Canonical Path (after `/api/v1/`) | Purpose |
| --- | --- | --- | --- |
| Remove | `GET` / `DELETE` | `connectors/dingtalk` | Retired DingTalk-only endpoint |
| Remove | `POST` | `connectors/dingtalk/connect` | Retired DingTalk-only endpoint |
| Remove | `PATCH` | `connectors/dingtalk/scopes` | Retired DingTalk-only endpoint |
| Remove | `GET` | `connectors/dingtalk/threads` | Retired DingTalk user threads endpoint |
| Remove | `GET` | `bots/{id}/threads` | Retired per-Bot external threads endpoint |
| Remove | `POST` | `bots/{id}/threads/{tid}/check`, `close` | Retired external thread actions |
| Add | `GET` / `DELETE` | `oauth-connectors/{provider}` | Read status (`?verify=1` supported) or disconnect a registered connector |
| Add | `POST` | `oauth-connectors/{provider}/connect` | Start OAuth flow (`{}`) or bind/rotate PAT (`{ "token": "..." }`) |
| Add | `PATCH` | `oauth-connectors/{provider}/scopes` | Update toggleable scopes for scoped connectors (e.g., DingTalk) |
| Add | `GET` | `bots/{id}/tool-ops` | List active 0-Token watches and tool ops (`?provider=...` supported) |
| Add | `POST` | `bots/{id}/tool-ops/watches/{wid}/check` | Trigger an immediate watch poll |
| Add | `DELETE` | `bots/{id}/tool-ops/watches/{wid}` | Stop and deactivate an active watch |

Security constraints:
- `{provider}` passes through `decode_path_segment()` (blocking encoded slashes, control chars, `.`, and `..`) and is additionally restricted to lowercase ASCII `[a-z0-9_-]+`.
- All mutating calls (`POST` / `PATCH` / `DELETE`) flow through `bots.command` with a `commandId`. PAT payloads are forwarded in memory only and are never written to logs, error messages, or `gateway-credentials.json`.
- Note: `GET /api/v1/approvals?status=pending` (referenced optionally in `host-bots.ts`) is not yet registered on `bot-gateway`; keep the existing fan-out fallback via `listMessages` and defer adding `approvals` to the Host allowlist until the server endpoint lands.

### 4.2 WebSocket Stream Events

Rust Host `stream.rs` already forwards gateway frames via `bots.event`. Update `useBotsWorkspace.ts` to handle:

- `connector.updated`: Payload is `OAuthCLIConnectorState`. Route by `payload.provider` to update the corresponding connector state (automatically transitioning `pending_auth` → `connected` or `expired`).
- `tool_ops.updated`: Payload is `{ botId?: string; provider?: string }`. Refresh `/api/v1/bots/{id}/tool-ops` for the affected Bot/provider so both `BotProgressStrip` and Connected Services active watches stay current.
- Remove the retired `thread.updated` handler.

### 4.3 Core TypeScript Contracts (`botTypes.ts`)

Add the shared types mirroring `bot-gateway` and `areal-pa`:
- `ConnectorAuthMode = "oauth_browser" | "oauth_device" | "pat"`
- `PlatformConnectorProvider = "dingtalk" | "antcode" | "arena" | "jiuzhou"`
- `OAuthCLIPendingAuth`, `OAuthCLIConnectorState`
- `BotAsyncWatch`, `BotToolOp`, `BotToolOpsSummary`
- `ApprovalSummaryField`, `ApprovalPresentation`, plus optional `actionKind` and `presentation` on `BotApproval`
- Add `"watching"` to `BotExternalThread["status"]` and project DingTalk `BotAsyncWatch` records through a pure `asyncWatchToExternalThread()` adapter instead of maintaining a parallel thread store.

## 5. Module 1: Unified Connected Services & Four Platform Connectors

### 5.1 Connector Matrix

| Service | `provider` | `authMode` | Auth & Management Flow | Extra Controls / Helper Links | Active Watches (`tool-ops`) | Disconnect Effect |
| --- | --- | --- | --- | --- | --- | --- |
| DingTalk | `dingtalk` | `oauth_device` | Start Device Flow → show `userCode` + open HTTPS verify URL / copy link / manual verify | Account-level scope toggles: `dm_send`, `dm_read` | DM follow-ups, group incremental watches | Stops sending DMs & reading replies; history preserved |
| AntCode | `antcode` | `pat` | Click Connect → expand inline password input → paste PAT → server validates & encrypts; rotate via `···` menu | External link button to `https://code.alipay.com/profile/personal_access_tokens` (`api`, `read_repository`, `write_repository`) | Repo/PR watches (when active) | Deletes server-stored PAT; disables git pull/push & PR workflows |
| Arena | `arena` | `pat` | Click Connect → expand inline password input → paste OpenAPI Token → server validates & encrypts; rotate via `···` menu | Helper copy directing users to Arena Console account management | Eval/pipeline watches (when active) | Deletes server-stored token; stops Arena platform calls |
| Jiuzhou Deploy | `jiuzhou` | `oauth_browser` | Click Connect → open intranet BUC auth URL in browser; pending box keeps Open Browser, Copy Link, and Check Status | None | Release watches (`deploy_release`) | Clears server BUC session; disables release queries & deploys |

**Personal Computers (Devices)** remains the fifth card, keeping its dual-entry pairing flow (6-digit code preview + 5-minute one-line CLI command) while aligning its card chrome and per-device `···` action menu with the unified connector cards.

### 5.2 Visual & Component Architecture (`DESIGN.md` Alignment)

1. **`BotServiceIcon.tsx`**:
   - Ports the 7 bespoke vector glyphs (`dingtalk`, `antcode`, `arena`, `jiuzhou`, `devices`, `knowledge`, `schedule`) as clean React `<svg viewBox="0 0 40 40">` graphics.
   - Replaces mobile's glossy multi-stop gradients with quiet `@areal/ui` semantic surface tint classes in `bots-workspace.css` (`is-brand`, `is-info`, `is-success`, `is-warning`, `is-neutral`), guaranteeing light/dark parity and passing `pnpm --dir clients/gui verify:design`.
2. **`BotOAuthConnectorCard.tsx`**:
   - **Header**: `BotServiceIcon` + service title + single-line status subtitle (`Connected · org · account · tokenHint` when connected; concise description when disconnected; amber/muted indicator for `pending_auth`, `expired`, or server-unavailable).
   - **Single trailing control**:
     - `disconnected` / `expired`: Primary `Connect` / `Reconnect` button (disabled when `available === false`). In `pat` mode, toggles the inline token form (`Collapse` while open).
     - `pending_auth`: Secondary `Regenerate` button paired with the temporary authorization panel.
     - `connected`: `@areal/ui` `DropdownMenu` trigger (`···`, accessible label) containing `Rotate Access Token` (PAT only), `Re-check Connection` (`verify=1` with toast feedback), and destructive `Disconnect` (gated by `ConfirmDialog` with explicit consequence labels).
   - **Form & secret hygiene**: PAT inputs use `type="password"` with explicit `<label>` elements, clear local state immediately on successful submit, and never persist plaintext tokens in renderer storage.
   - **Active watches footer**: When connected and any Bot has `active === true` watches for that provider, displays an `Active Background Watches (N)` section with jump-to-Bot navigation, status `Badge`, and one-click Stop.
   - **Global sync button**: Header action in `BotServicesView` refreshes all 4 connectors (with `verify=1` for `connected`/`pending_auth`), per-Bot `tool-ops`, and user devices in parallel.
   - **Error feedback**: Connector and device errors render via `formatUserError()` as three-part `Callout` blocks with collapsible technical details.
3. **Built-in Capabilities Tab**:
   - Removes retired Board hosting claims and focuses on active built-in capabilities (Collaborative Knowledge Base, Background Scheduled Patrols, Approval Guardrails) paired with `BotServiceIcon`.

### 5.3 Cross-Surface Integration

1. **`BotInspectorPane` Boundaries**:
   - Keeps existing DingTalk account-level scope switches and trusted routines count.
   - Adds three compact account-level status rows inside the same `SettingsGroupCard` for **AntCode**, **Arena**, and **Jiuzhou Deploy** (`Connected` / `Pending` / `Disconnected` badges) plus a `Manage Connected Services` action jumping directly to `activeView = "services"`.
2. **`BotProgressStrip`**:
   - Reads active `BotAsyncWatch` records from `toolOpsByBot[botId]` alongside `routinesByBot[botId]`.
   - Collapsed headline summarizes routine progress and active watches across DingTalk DMs/groups and Jiuzhou releases.
   - Expanded drawer groups DingTalk watches (via `asyncWatchToExternalThread()`: Check Now, Draft Follow-up, Stop) and platform watches such as Jiuzhou releases (target summary, external ref ID, status badge, Check Now, Stop).

## 6. Module 2: Server-Driven Structured Approvals & Dynamic Inbox

### 6.1 Classification Precedence (`botReconcile.ts`)

Refactor `classifyApprovalCard(approval: BotApproval)`:
1. **Primary (`approval.presentation`)**: Consume `provider`, `providerLabel`, `riskLevel`, `tone`, `icon`, `tagLabel`, `sectionLabel`, `summaryFields`, and `warnings` directly. Derive `isHighRisk = riskLevel === "high" || tone === "danger"`.
2. **Minimal fallback (no `presentation`)**: Detect local-device approvals (`本机 Codex` / `你的电脑` or device+project impact markers) and treat everything else as `general`. Remove fragile global keyword scanning.

### 6.2 Structured `BotApprovalCard` (`BotCards.tsx`)

Extend the existing `@areal/ui/compositions` `DecisionCard` usage:
- Render `meta.warnings` in a prominent `Callout` (`danger` for high-risk actions such as production Jiuzhou deploys, `warning` otherwise) directly below the title.
- Render `meta.summaryFields` as a compact key-value `<dl>` block with highlight support (`field.highlight`) visible before expanding full details.
- Preserve inline draft editing (`editableDraft`) and routine-level trust (`scope: "routine"`), and display `once` / `routine` / `bot_rule` accurately on settled cards.

### 6.3 Dynamic `BotApprovalInbox` (`BotApprovalInbox.tsx` & `botApprovalStore.ts`)

- Generalize `ApprovalInboxCategory` from hardcoded `"all" | "dingtalk" | "device" | "general"` to `"all" | string` keyed by normalized `provider`.
- Enrich `BotApprovalInboxItem` with `providerKey`, `providerLabel`, and `isHighRisk`.
- Dynamically build filter chips from currently pending items (always showing `All`, plus non-zero provider chips such as DingTalk, AntCode, Jiuzhou Deploy, Personal Computer, and General).

## 7. Module 3: User-Centric Copy, Wait Reassurance & Three-Part Errors

Add two pure utility modules aligned with [DESIGN.md](../../DESIGN.md) UX Writing rules:

1. **`clients/gui/renderer/src/bots/botUserCopy.ts`**:
   - `humanizeBotActivity(raw, phase)` & `humanizeStepLabel(raw)`: Translate `pa-sandboxd`, `sandboxd`, `Codex`, `Arena`, raw gateway tool names, and `"专属电脑"` into calm user-facing Chinese labels, covering `antcode_*`, `arena_*`, `jiuzhou_*`, and `dingtalk_*` tool prefixes.
   - `humanizeErrorMessage(raw, completedSteps)`: Humanize `msg.kind === "error"` turn errors (timeout, rate limit / 429 / TPM, transient network/runtime glitches) with preserved progress counts and next-step guidance.
   - `formatAssistantWaitHint(elapsedSec)`: Show a calm reassurance hint once foreground work exceeds 12 seconds, cleaning up timers on idle and respecting `prefers-reduced-motion`.
2. **`clients/gui/renderer/src/bots/botErrorCopy.ts`**:
   - `formatUserError(rawInput, fallback)`: Produce `{ summary, guidance, detail? }` (what happened + data safety reassurance + next step), keeping raw technical strings inside an explicit collapsible disclosure.
3. **Integration points**: `computerFriendlyBanner()` in `botTypes.ts`, live activity row & `StepsDisclosure` & error bubbles in `BotMessages.tsx`, and error callouts in `BotServicesView.tsx` / `BotOAuthConnectorCard.tsx`.

## 8. Module 4: Board Retirement Cleanup

Remove retired Board references across Host and GUI:
- `core/host/src/bots/client.rs` & `tests.rs`: remove `boardEnabled` from `probe()` responses and test fixtures.
- `clients/gui/renderer/src/host-bots.ts`: remove `UploadAttachmentParams.syncToBoard` and `boardEnabled` parsing.
- `clients/gui/renderer/src/bots/botTypes.ts`: remove `boardEnabled`, `boardId`, and `boardUrl` fields.
- `clients/gui/renderer/src/bots/useBotsWorkspace.ts`: remove `boardEnabled` from fallback probe state.
- `clients/gui/renderer/src/bots/BotComposer.tsx`: remove `syncToBoard` checkboxes and upload flags.
- `clients/gui/renderer/src/bots/BotAccountView.tsx`: remove the `Board 托管` badge from probe diagnostics.
- `clients/gui/renderer/src/bots/BotServicesView.tsx`: remove retired Board hosting copy from Built-in Capabilities.

## 9. Phased Implementation Plan

1. **Slice 1 — Rust Host Route Migration & Cleanup**: Update `store.rs` allowlist + provider segment validation, remove `boardEnabled` in `client.rs`, and expand `bots/tests.rs`.
2. **Slice 2 — GUI Data & State Layer**: Extend `botTypes.ts` and `host-bots.ts`, add unified connector controller & `tool-ops` wiring in `useBotsWorkspace.ts`, migrate WS handlers to `connector.updated` and `tool_ops.updated`.
3. **Slice 3 — Connected Services & Cross-Surface UI**: Build `BotServiceIcon.tsx` and `BotOAuthConnectorCard.tsx`, upgrade `BotServicesView.tsx`, wire `BotInspectorPane.tsx` Boundaries and `BotProgressStrip.tsx` unified watches.
4. **Slice 4 — Structured Approvals, Humanized Copy & Board Cleanup**: Upgrade `botReconcile.ts`, `BotCards.tsx`, `botApprovalStore.ts`, `BotApprovalInbox.tsx`; add `botUserCopy.ts` and `botErrorCopy.ts`; finish Board cleanup in `BotComposer.tsx` and `BotAccountView.tsx`.

## 10. Verification Matrix

| Layer | Command / Entry | Acceptance Criteria |
| --- | --- | --- |
| Rust Host unit tests | `cargo test -p areal-host bots` | New routes allowed; retired routes return `FORBIDDEN`; invalid `{provider}` segments rejected; PAT never persisted or logged; `commandId` idempotency & `UNKNOWN` preserved |
| GUI unit & component tests | `pnpm --dir clients/gui test` (`host-bots.test.ts`, `botsWorkspace.test.tsx`, new `botUserCopy.test.ts` / `botErrorCopy.test.ts`) | All 3 auth modes, PAT input cleared on submit, WS `connector.updated`/`tool_ops.updated` sync, structured `presentation` approvals & dynamic inbox filters, humanized copy & three-part errors |
| Design system & type gates | `pnpm --dir clients/gui verify:design`, `pnpm --dir clients/gui typecheck` | Zero magic colors, zero forbidden styling escapes, light/dark semantic token compliance |
| Shared Web & Desktop journeys | `test:web-journeys` + isolated Electron run (light/dark & narrow viewport) | All 5 connector states render cleanly; external links enforce HTTPS only; Inspector quick jump works; `BotProgressStrip` checks and stops watches |
| Documentation check | `python3 scripts/check-docs.py` | Paired CN/EN headers, links, and anchors pass |
