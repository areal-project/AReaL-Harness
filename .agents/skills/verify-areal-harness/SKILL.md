---
name: verify-areal-harness
description: "Drive and prove real user-facing behavior of AReaL-Harness across its shared Web/Desktop Workbench UI, real Host/Core/Runtime, Electron shell, and CLI/TUI in an isolated disposable environment. Use when a live journey is required to verify UI, Host/Core protocol, conversation, side-chat, settings, worktree, schedule, or CLI changes with durable evidence."
---

# Verify AReaL-Harness

Drive the real AReaL-Harness stack (shared Host + Core + Runtime + built React Workbench UI, plus optional Electron Desktop shell and `areal` CLI) the way a user does, in an isolated disposable data directory, and retain proof artifacts after teardown.

## Surfaces & Isolation

- **Primary surface — Shared Web Workbench (`Host` + `Core` + `Runtime` + built Renderer):** `target/debug/areal` starts a real per-user Host daemon that binds an ephemeral loopback port (`http://127.0.0.1:<port>/`) and serves `clients/gui/renderer/dist` over the same Host WebSocket protocol (`ws://127.0.0.1:<port>/host/socket`) used by Electron Desktop and Mobile Remote.
- **Secondary surfaces:**
  - **Desktop (Electron):** `clients/gui/app` wrapping the same Renderer + native desktop shell capabilities (native dialogs, embedded browser pane, SnapShots, desktop quit/host handoff). Use for shell-specific behavior; prefer the shared Web Workbench for shared business journeys.
  - **CLI / TUI:** `target/debug/areal` (`exec`, `host`, `service`, `tasks`, `worktree`, `plugin`, `config`, interactive TUI via PTY).
  - **Mobile Remote:** iOS uses NSH. The React/Capacitor mobile shell is deprecated. Verify native behavior separately on a simulator or device.
- **Concurrent isolation:** Multiple verification instances can run side by side safely. Each run allocates its own `/tmp/areal-v-<runId>/` scratch directory (keeping macOS Unix socket paths well under `SUN_LEN` 104 bytes), an ephemeral loopback port, a disposable Git workspace (`demo/`), a local deterministic SSE model server, and explicit isolation variables (`AREAL_GUI_USER_DATA`, `AREAL_CORE_HOME`, `AREAL_CORE_USER_HOME`, `AREAL_HARNESS_HOME`, `AREAL_HARNESS_SERVICE_HOME`, `AREAL_CORE_CONFIG`).
- **Hard boundary:** Never run against, symlink into, or write back to `~/.areal` or `~/Library/Application Support/AReaL Harness GUI`. Never drive a Host instance that was not started by the current verification run.

## Prerequisites & Builds

The local `.agents/scripts/with-ci-env.sh` prefix in examples is optional. On a clean checkout, activate Node 24.22.1 for GUI and Relay, Python `.venv` and a short macOS `TMPDIR`, then omit the prefix. Run `.mjs` scripts with `node`.

If Core/Runtime or Renderer sources changed since the last build, rebuild before launching:

```sh
make build
make gui-build
```

## Launch

Start a fresh isolated instance from an empty data directory (seeds the `demo` Git repo, writes `config.toml` with models `fixture` and `fixture-alt`, starts the local deterministic SSE model server, starts real Host, and waits until `<serviceHome>/host/auth-binding.json`, `<serviceHome>/host/endpoint.json`, `<serviceHome>/host/web-bind.json`, `areal host status --json`, and `GET <origin>/` returning `<div id="root">` all succeed):

```sh
# Full Shared Web Workbench + Host V2 native parent connection + real Host/Core/Runtime (default, no Electron)
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs launch \
  --name <runId> \
  --evidence /tmp/areal-verify-evidence-<runId>

# Electron Desktop shell mode (only when verifying desktop-native windows, menus, Keychain, IME, SnapShots, WebContentsView)
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs launch \
  --mode desktop \
  --name <runId> \
  --evidence /tmp/areal-verify-evidence-<runId>

# Lightweight Host-only mode (for CLI / Host / areal exec checks without workbench source)
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs launch \
  --mode host \
  --name <runId> \
  --evidence /tmp/areal-verify-evidence-<runId>
```

> Note: `--mode web` is the default — it starts real Host + a headless Host V2 native parent connection (`HostClient({ nativeDesktop: true })` from `@areal/client/node`) without launching Electron, exposing the shared model catalog, session env credentials, and workbench actions (`打开项目`, `定时任务`, `插件`) over Host's loopback Web UI. Use `--mode desktop` only for Electron native shell verification, and `--mode host` for pure CLI/Host checks.

`launch` prints JSON containing `sessionFile` (`/tmp/areal-v-<runId>/session.json`), `evidenceDir`, `origin` (`http://127.0.0.1:<port>`), `hostId`, `generation`, `hostPid`, `modelPort`, and `projectDir`.

**Ready means usable, not just process up:** `launch` does not return until `<serviceHome>/host/endpoint.json` is published, `areal host status --json` confirms matching `hostId` and `generation`, and `GET <origin>/` returns HTTP `200` with the built Workbench HTML.

## Doctor

Run this read-only check first after launch and whenever anything looks off:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs doctor \
  --session /tmp/areal-v-<runId>/session.json
```

`doctor` verifies:
1. **Build identity** via `scripts/verification.py doctor` (Core, `areal-runtime`, `areal-runtime-fs`, and `clients/gui/renderer/dist` hashes match the current checkout).
2. **Process health** for the recorded `hostPid`, `modelPid`, and optional `electronPid`.
3. **Host ownership** (`areal host status --json` matches `session.json` `hostId`, `generation`, and `pid`, proving you are not talking to the user's real Host).
4. **Loopback Web UI** (`GET <origin>/` returns HTTP `200` with `#root`).
5. **Readable control plane** (`areal host web devices` and `areal service list --json`).

It writes `<evidenceDir>/doctor-status.json` and `<evidenceDir>/doctor-build-*.json` and exits `0` only if every check passes.

## Drive

Read [features/README.md](./features/README.md) first, then follow the matching feature recipe.

### 1. First-time browser pairing (required once per browser profile)

1. Open `<origin>/` in the browser (`preview_open` + `preview_navigate`, or headless Playwright from `clients/gui/app/package.json`).
2. The page displays a pairing command matching `areal host web approve <uuid>`.
3. Approve that device against **this** isolated Host only:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs approve-web \
  --session /tmp/areal-v-<runId>/session.json <requestId> \
  --scope observe,submit,approve,manage
```

4. Click `检查批准状态` in the browser and wait for `[data-testid="chat-input"]` to appear.

### 2. Stable UI handles (prefer ARIA roles/labels & `data-testid` over coordinates)

- Workbench root & active identities: `[data-testid="areal-workbench"]` (`data-project-id`, `data-thread-id`)
- Application rail (`nav[aria-label="应用导航"]`): Home (`首页`), Scheduled Tasks (`定时任务`), Plugins (`插件`), Settings (`button[aria-label*="设置"]`)
- Project open & new draft: `button[aria-label="项目分类"]`, `button[aria-label="打开项目"]`, `button[aria-label="在项目 demo 中新建对话"]`
- Composer: `[data-testid="chat-input"]`, `button[aria-label^="选择模型"]` (`role="radio"`), `button[aria-label="发送"]`, `button[aria-label="暂停执行"]`, `button[aria-label="继续执行"]`, `.composer-queue`
- Permission approval & turns: `.decision-card[data-interaction="approval"]` (`允许` / `拒绝`), `[data-turn-status="completed"][data-latest-turn="true"]`, `section[data-turn-status="interrupted"]`
- Side Chat: type `/side` -> `role="option"` -> `[data-testid="side-chat-pane"]`, `[data-testid="side-chat-input"]`, `[data-testid="side-chat-send"]`
- Settings modal: `role="dialog"` (`aria-label="设置"`), `.settings-navigation-item`, close `button[aria-label="返回应用"]`
- Worktree starter: `button[aria-label="新会话工作区"]` (`起始分支`, `项目环境`)

### 3. CLI / Host / Core driving

Always route CLI commands through `verify-env.mjs cli` so they inherit the isolated `AREAL_*` env and never touch `~/.areal`:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli \
  --session /tmp/areal-v-<runId>/session.json -- host status --json

.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli \
  --session /tmp/areal-v-<runId>/session.json -- exec --output-format json \
  --workspace /tmp/areal-v-<runId>/demo "[direct] verify cli"
```

### 4. Authoritative Core & outbound model observation

Do not rely solely on UI text. Verify mutations against authoritative Core state (reusing `clients/gui/scripts/support/core-observation.mjs`) and outbound model logs:

```sh
# Authoritative Core thread/read
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs core-thread \
  --session /tmp/areal-v-<runId>/session.json \
  --thread <threadId> \
  --out /tmp/areal-verify-evidence-<runId>/core-thread.json

# Outbound model request metadata (model ID, prompt preview, no credentials)
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs model-log \
  --session /tmp/areal-v-<runId>/session.json
```

### 5. P0 Conversation & Composer UX Scorecard & Live Exploratory GUI Hunter

For P0 conversation and Composer changes, run the one-shot UX Scorecard helper to evaluate functional facts + Core authority, response latency (`clients/gui/scripts/ux-checks.mjs`), editor DOM continuity, state honesty, `@axe-core/playwright` accessibility scans, and wide/narrow + dark/light visual captures in a single isolated run:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/p0-ux-scorecard.mjs \
  --name <runId> \
  --evidence /tmp/areal-p0-scorecard-<runId>
```

Pass `--strict-a11y` to fail on `serious` axe-core findings as well as `critical` ones. Outputs `p0-ux-scorecard.json`, `p0-ux-scorecard.md`, `core-thread.json`, `model-log.json`, screenshots, and ARIA snapshots inside `<evidenceDir>`, then automatically runs `verify-env.mjs cleanup`.

For broader **exploratory GUI bug discovery** beyond P0 happy paths (all Settings tabs, Scheduled Tasks + editor, Plugins, double-queue + approval, long unbroken text stress, Side Chat narrow-mode 960px visibility/hit-test, real light-theme switch, Core reconciliation, plus neutral screenshots for zero-context L4 blind cognitive review via `areal-ui-critique`), run the Always-On Oracle live hunter:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/live-gui-hunter.mjs \
  --name <runId> \
  --evidence /tmp/areal-gui-hunter-<runId> \
  --strict
```

Outputs `hunter-report.json`, per-step screenshots, Core thread snapshots, `<evidenceDir>/blind-screens/blind-review-manifest.json`, and standardized **Action-Delta Evidence Packs** under `<evidenceDir>/evidence-packs/manifest.json` (`before`/`after` + clamped 1:1 ROI crops + compact 0-Token Ground Truth Digest + Core/Model-Log reconciliation). Automatically runs `verify-env.mjs cleanup` when launched without `--session`.

To run the **Amnesia Defect Oracle + Read-Only Triage** loop on those packs:

```sh
# 1. Generate a zero-source-code Oracle brief from collected packs
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/oracle-verdict.mjs prepare-prompt \
  --packs /tmp/areal-gui-hunter-<runId>/evidence-packs/manifest.json \
  --out /tmp/areal-gui-hunter-<runId>/oracle-brief.md

# 2. Hand ONLY oracle-brief.md (and its listed PNGs) to a zero-context subagent -> save JSON to oracle-raw.json
# 3. Validate against 5 defect enums + evidence thresholds, filter noise, merge optional read-only Triage, render report
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/oracle-verdict.mjs validate \
  --packs /tmp/areal-gui-hunter-<runId>/evidence-packs/manifest.json \
  --input /tmp/areal-gui-hunter-<runId>/oracle-raw.json \
  --triage /tmp/areal-gui-hunter-<runId>/triage.json \
  --out /tmp/areal-gui-hunter-<runId>/oracle-validated.json \
  --markdown /tmp/areal-gui-hunter-<runId>/diagnosis-report.md
```

### 6. Existing repo regression harnesses (do not duplicate)

For full regression suites and desktop/fault-injection contracts, invoke the registered scripts in `clients/gui/scripts/test-manifest.json` (guided by [testing](../testing/SKILL.md)):

- Shared Web journeys (W0–W6 + UNKNOWN drop): `.agents/scripts/with-ci-env.sh pnpm --dir clients/gui run test:web-journeys`
- Desktop Electron end-to-end: `.agents/scripts/with-ci-env.sh pnpm --dir clients/gui run test:e2e`
- Approval & Ask User interactions: `.agents/scripts/with-ci-env.sh pnpm --dir clients/gui run test:interactions`
- Model selection & credential hot-apply: `.agents/scripts/with-ci-env.sh pnpm --dir clients/gui run test:model-selection`
- Host transport fault injection: reuse `clients/gui/scripts/support/host-transport-barrier.mjs`
- Conversation reading: follow `docs/development/conversation-reading-acceptance.md` and run `pnpm --dir clients/gui run test:conversation-reading:cold`. Its deterministic RPC fixture proves Renderer behavior. For Host/Core claims, obtain the matching request receipt separately.
- Inline edit and focus: run `pnpm --dir clients/gui run test:conversation-continue` with a real isolated Host/Core.
- Signed `.app`/DMG & macOS system permissions: read [mac-acceptance](../mac-acceptance/SKILL.md)

## Evidence

Store all proof artifacts inside `<evidenceDir>` (outside `/tmp/areal-v-<runId>/` so cleanup never deletes them):

- **Proof standards:**
  - Exercise real user paths (UI controls, Host WebSocket, `areal` CLI), never internal state setters or test-only bypass endpoints.
  - Capture both the **action** and the **resulting state** (screenshots + ARIA snapshots for UI; exact command, stdout, stderr, exit code for CLI).
  - For timing and focus, match screenshots, ARIA snapshots and probe JSON by runId, target, action window and frame number. Report gaps in sampling or correlation.
  - Verify **authoritative side effects** alongside what is visible: Core `thread/read` (`core-thread`), workspace files on disk, `areal service list --json`, and `model-log` for outbound model IDs.
  - Mocks are permitted **only** at the external model provider boundary (local deterministic SSE server) unless explicitly verifying a real provider.
  - Never write API keys, bearer tokens, browser auth tickets, or private user data into logs or evidence files.
  - Report actual scope honestly: source build vs packaged `.app`, local deterministic model vs real provider, Web Workbench vs Desktop Electron vs Mobile, and list any skipped or unverified entry points separately.

## Cleanup

Always run cleanup after both passing **and** failing runs so no isolated Host, Core, Electron, or model server processes are stranded:

```sh
.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cleanup \
  --session /tmp/areal-v-<runId>/session.json
```

Cleanup rules enforced by `verify-env.mjs cleanup` (aligned with `clients/gui/scripts/application-cleanup.mjs`):
1. Never kills by process name or command-line pattern; only addresses recorded PIDs and the session's original `hostId` + `generation`.
2. Stops the isolated Host via `areal host stop --request-id <uuid> --expected-generation <gen> --cancel --json`, saving `host-stop-reference.json` and `host-stop.json`. If the stop response is lost, it queries `areal host operation <original-requestId> --json` and preserves `unknown` rather than issuing a duplicate stop request.
3. Confirms `hostPid` and every service in `areal service list --json` has exited.
4. Deletes `/tmp/areal-v-<runId>/` scratch state and **preserves** `<evidenceDir>`, writing `<evidenceDir>/cleanup.json`.

After cleanup, verify that `<evidenceDir>` and its proof artifacts still exist on disk (`ls -la <evidenceDir>`).

## Helpers

All shipped helper commands live in `.agents/skills/verify-areal-harness/scripts/verify-env.mjs` (executable):

| Command | Purpose |
|---|---|
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs launch [--mode web\|desktop\|host] [--name <id>] [--evidence <dir>]` | Create isolated scratch/git seed/local SSE model and start real Host + headless Host V2 native parent connection (default `web`, no Electron), Electron `desktop`, or `host`-only until usable |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs doctor --session <session.json>` | Read-only check of build receipts (`scripts/verification.py doctor`), Host ownership, HTTP readiness, devices, services |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs approve-web --session <session.json> <requestId>` | Approve browser device pairing on the isolated Host |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <session.json> -- <areal-args...>` | Run any `areal` CLI subcommand inside the isolated environment |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs core-thread --session <session.json> --thread <id>` | Authoritative Core `thread/read` observation via `clients/gui/scripts/support/core-observation.mjs` |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs model-log --session <session.json>` | Read outbound local model request metadata |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cleanup --session <session.json>` | Stop owned processes by original identity/PID, delete scratch, preserve evidence |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/p0-ux-scorecard.mjs [--name <id>] [--evidence <dir>] [--strict-a11y]` | Run end-to-end P0 Conversation & Composer UX Scorecard (functional + Core authority + latency + honesty + axe a11y + visual matrix + cleanup) |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/live-gui-hunter.mjs [--name <id>] [--evidence <dir>] [--session <session.json>] [--strict]` | Run Always-On Oracle exploratory live GUI sweep across Settings/Schedules/Plugins/Approval+Queue/Side Chat 960px hit-test + Action-Delta Evidence Packs (`<evidenceDir>/evidence-packs/manifest.json`) |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/oracle-verdict.mjs <prepare-prompt\|validate> --packs <manifest.json> [...]` | Build zero-source-code Defect Oracle brief, enforce 5-enum evidence validation & noise filtering, compute dedup fingerprints, and merge read-only Triage into a Markdown diagnosis report |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/real-model-gui-scenarios.mjs [--model-mode fixture\|live] [--scenarios 1,2,3,4] [--live-config <toml>] [--live-api-key-env <ENV>] [--name <id>] [--evidence <dir>] [--strict]` | Run multi-step tool+approval, slow-streaming concurrency, approval reject/approve, and mid-stream pause/resume GUI scenarios with Core reconciliation, zero-credential-leak scan, and Oracle-ready Action-Delta Evidence Packs |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/long-task-soak.mjs [--mode desktop\|web] [--cycles 8] [--warmup 1] [--core-bin <path>] [--name <id>] [--evidence <dir>] [--strict]` | Run multi-cycle deterministic long-task stability soak covering Electron close-to-background residency (`desktop`), mid-stream WebSocket disconnect & `UNKNOWN` no-replay recovery, and post-GC Renderer/Host/Core/Runtime memory, FD, and child-process leak gates (`metrics.jsonl`) |
| `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/patrol-runner.mjs [--suites hunter,scenarios,soak] [--soak-mode desktop\|web] [--soak-cycles 8] [--model-mode fixture\|live] [--scenarios 1,2,3,4] [--baseline <prev-summary.json>] [--out <dir>] [--strict]` | Orchestrate scheduled or on-demand end-to-end patrol (`live-gui-hunter` + `real-model-gui-scenarios` + `long-task-soak` + `oracle-verdict prepare-prompt`), compute baseline regression & resource deltas, scan for credential leaks, and write `patrol-summary.json` + `patrol-report.md` |

## Feature Map

See [features/README.md](./features/README.md) for the maintained user-facing feature index and per-feature verification recipes.
