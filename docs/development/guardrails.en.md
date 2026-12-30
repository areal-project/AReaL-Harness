[中文](guardrails.md) | **English**

# Rules and Automated Guardrails Matrix

When maintaining engineering rules, turn any recurring failure without deterministic enforcement into an architecture, type, lint, or test gate first, then record it below. See [AGENTS.md](../../AGENTS.md) for general workflow pointers and [REVIEW.md](../../REVIEW.md) for judgement-based review checks.

| Rule | Automated Check (Unified Local & CI Command) |
| --- | --- |
| Public repository hygiene (no internal terms, local paths, or high-confidence secrets) | `make check-public-hygiene` (`pre-commit` / CI) |
| Verify and GUI checks cancel older runs only within a PR or across `main` pushes. Merge groups and manual runs stay independent. | `python3 -m unittest scripts.tests.test_ci_contracts` |
| Routine workflows schedule no macOS runners. Local pre-release checks require a clean matching SHA and complete native evidence. | `make release-macos-checks SHA=…` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| Each macOS consumer check runs once with same-shard attempt integrity. Exactly one applicable container route runs. PR and merge-group timing stay separate. | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/ci-timing.py` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| Linux doc-tests reuse the nextest build directory and produce a separate report. Verify rejects missing results and failed required producers. | `python3 -m unittest scripts.tests.test_ci_contracts scripts.tests.test_ci_scope` |
| Clean pre-review delegates only matching commands selected for local push. Trusted PRs can exclude the paired Host API, backend lifecycle and Runtime guide pages when identifying affected Rust tests. Other checks retain the full diff. | `python3 -m unittest scripts.tests.test_pre_review scripts.tests.test_ci_contracts` |
| Verified PRs confined to crate integration tests retain Verify. Relay-only PRs also require transport and real Host protocol tests with their build dependencies. Both paths require `GUI gate`. | `python3 -m unittest scripts.tests.test_ci_contracts -k test_non_gui_pr` |
| GUI and Relay share Node 24.22.1. Portable excludes the two separately installed Relay suites by name. Check CLI version rejection and staged upgrades locally. | `python3 -m unittest scripts.tests.test_check_changed -k relay` · `pnpm --dir clients/gui test:relay-service` |
| CLI-only changes may include `docs/` and keep Verify, real `areal` consumers and their build inputs. Mixed code, dependency manifests, affected journeys and fallback plans keep full GUI coverage. | `scripts/ci-scope.py` + `scripts/ci-gate.py` · `python3 -m unittest scripts.tests.test_ci_contracts -k test_cli_` |
| Both macOS tiers require a verified PR comparison and an exact main queue ruleset with a visible, empty bypass list. Deferred IDs must be explicit, and merge candidates must have full applicable coverage. | `scripts/ci-scope.py` + `scripts/ci-gate.py` + `scripts/verification-evidence.py` · `python3 -m unittest scripts.tests.test_ci_contracts scripts.tests.test_verification` |
| Layer boundaries, the serde and serde_json allowlist for `areal-host-protocol`, the `areal-client-transport` dependency allowlist, pure OS/IO-free `areal-client-core` (including `std` alias chains and Clippy bans), and no direct desktop bridge in Renderer | `scripts/check-architecture.py`, `clients/client-core/clippy.toml`, `vp check` `areal/no-renderer-desktop-bridge` (`pre-commit` / `pre-push` / CI) |
| Run the macOS blocking Host identity tests and Clippy with only `uds` enabled | `make pre-review` · `clients/nsh/verification/verify.sh rust-tests` · `make verify-native` · `native-client-uds` |
| Pure shared TS layer `clients/client-ts` isolation (zero external/workspace packages, zero Node builtins, zero React/Electron/NSH, zero DOM/storage globals including `globalThis[...]` and transitive `.js -> .ts` imports) and `clients/nsh` independence from `clients/gui`, `../gui` and `@areal/ui-web`/`@areal/harness-ui`/`@areal/client`/`@areal/workbench` across TS/TSX/JS/MJS/CJS imports, non-contract type imports, dynamic loads, and JSON/TOML/RS/SH config/script files (never allowlisting app/build/`package.json`) | `scripts/check-architecture.py` (`client-ts-purity` / `nsh-no-new-gui-runtime-imports` / `nsh-no-gui-config-or-script-refs` in `schemas/architecture-manifest.json`, `scripts/tests/test_check_architecture.py`), `node --test "clients/client-ts/src/**/*.test.ts"` (`pre-commit` / `pre-push` / CI `early` & `gui-portable`) |
| Host protocol schema (including mutually exclusive `ConversationItemPatch` `oneOf`), generated bindings, and desktop contract sync, including native methods, loopback writes, and scoped Settings pages and operations | `make host-protocol-fast` / `make host-protocol-static` (`pre-commit` / CI) |
| Verify project skill writes and both values of `includeDefaultSelection` over Unix and both native loopback origins | `python3 -m unittest scripts.tests.test_host_protocol_schema` / `pnpm --dir clients/gui test:host-protocol-conformance` |
| Local push retains reverse dependencies and builds the runtime before CLI tests. Both runners retry empty selections with the full crate and reject zero tests. Mixed changes type-check test targets locally and retain the Linux CI shards | `scripts/check-changed.py` · `scripts/tests/test_check_changed.py` · `scripts/tests/test_ci_contracts.py` · `scripts/tests/test_git_hooks.py` |
| Rust async state machine size <= 64 KiB (prevents Linux 2 MiB debug stack overflow) | `Cargo.toml` + `clippy.toml` `clippy::large_futures` (`make lint` / `pre-push` / CI `rust-lint`) |
| No `std` locks or `RefCell` borrows held across `.await` in Rust | `Cargo.toml` `clippy::await_holding_lock` / `await_holding_refcell_ref` (`make lint` / `pre-push` / CI `rust-lint`) |
| No new synchronous Vault/Subscription reads on `core/host` async paths | `scripts/tests/test_sync_vault_in_async.py` (`make script-test` / CI) |
| Rust fault-injection test hooks keyed by path or ID | `scripts/tests/test_rust_test_hooks.py` (`make script-test` / CI) |
| React Hooks never placed after early returns or conditional branches | `clients/gui/vite.config.mts` `react/rules-of-hooks` (`vp check` / `pre-commit` / CI `gui-check`) |
| No restyling `@areal/ui-web`, native `title`, `transition-all`, bare `ResizeObserver`, silent IDB aborts, functional `*ErrorBoundary` shells, or unjustified lint disables | `clients/gui/vite.config.mts` `areal/no-restyle`, `areal/no-functional-error-boundary`, etc. (`vp check` / `pre-commit` / CI `gui-check`) |
| Standalone controls survive host resets and respect renderer utilities | `clients/gui/scripts/verify-ui-tarballs.mjs` (`pnpm test:ui-browser`) |
| Smoke/acceptance scripts must not replace or subclass WebSocket, patch transport prototypes, use `async` `waitForFunction`, import `createServer` directly from `vite`/`vite-plus`, or scrape `package.json` `exports` into Vite `optimizeDeps` | `clients/gui/vite.config.mts` `areal/no-smoke-transport-patch`, `areal/no-async-wait-for-function`, `areal/no-direct-vite-smoke-server`, `areal/no-smoke-exports-scrape` (`vp check` / `pre-commit` / CI `gui-check`) |
| Chromium launches in GUI scripts use the shared helper to preserve native scrollbars. | `areal/no-raw-chromium-launch` · `vp check` · `test:script-units` |
| Every Host and local-service Rust source selects a journey or has an explicit exemption | `scripts/check-journeys.py` and single-file Linux and Darwin selection tests in `test_architecture_journeys.py` |
| GUI `testFiles` must be reachable from their command. Electron requirements include imported support code. | `pnpm --dir clients/gui run verify:tests` and `test:manifest`. Run `test:plugin-p2-hooks` separately for hook execution and receipts. |
| Linux path isolation requires native sandbox support in CI | `runtime/exec-native/src/tests.rs` and `AREAL_REQUIRE_NATIVE=1` in both native test images |
| Register popup triggers inside HoverActions and keep layout stable on hover and open. | `make pre-review` runs `popup-anchor-lint.mjs` for GUI changes. Push and CI run the full `design-suite` when the plan selects `gui-design-contracts`. |
| Isolate configuration directories, select crate integration tests and run focused queue and model selection web smokes on local push. Reuse local Core and Runtime artifacts only when all changed files are GUI files outside the build inputs. Check file digests, build receipt and embedded input hash before reuse. Rebuild on mismatch. | `scripts/check-changed.py --phase push` · `scripts/verification.py ensure-smoke-core` · `python3 -m unittest scripts.tests.test_check_changed scripts.tests.test_verification` |
| Only shared UI and listed shell components may use the seven literal layout roles. Register each file, role, count and reason in `design-system/layout-roles-baseline.json`. Every change requires design system review and sign-off. | `areal/valid-layout-role` · `ui-guardrails-lint.mjs` · `gui-health.mjs --check --base=<commit>` |
| Linux browser jobs install Noto CJK. A layout violation or `AREAL_LAYOUT_CONTACT_SHEET=1` produces a labeled PNG and `report.json`. | From the GUI directory, set `AREAL_LAYOUT_REPORT` to the logged layout report and pass `--journey scripts/support/contact-sheet.mjs --always-l3-fast` to ux-verifier. CI only writes evidence and makes no model calls. |
| First-party GUI test/spec files must not call `.skip()` or `.only()` on tests imported from `vitest` or `node:test`. Conditional platform skips remain valid. Reading P0-A and P0-B must each check their measured probe with default limits. | `areal/no-disabled-test` (`vp check` / `pre-commit` / CI `gui-check`) |
| Real Host journeys check streaming deltas, interruption and continuation, and persisted settings and schedules. Cloud source verification requires the explicit local debug build and compares build identities before and after the run under the slot lock. | `journey-manifest.json` registers `test:web-journeys` and `test:desktop-settings`. Local checks `test:schedule-desktop` and `test:cloud-lifecycle` are listed only in `test-manifest.json` and require `AREAL_TEST_HOST_KEYCHAIN=1` on macOS. CI smoke excludes both. Cloud records `source-target-debug` and `fixed-slot` separately. |
| Hold the reading anchor within 2px during overlapping pagination and streaming. Keep the inline editor focus ring unclipped and Cancel reachable by Tab. | In `journey-manifest.json`, `reading-continuity` selects `test:conversation-reading:cold` and `test:reading-ownership-cache`. For matching paths, `make pre-review` runs `reading-stream-p0.test.mjs` once. `test:script-units` checks the first, peak and final drift limits. `inline-edit-focus` selects `test:conversation-continue`. CSS edits retain the visual audit. |
| Set an explicit variant on new or edited shared Buttons. Each task area has at most one primary action. Compact buttons retain their width in column layouts. | `design-system-changes.mjs` compares each component and JSX call against the base. `audit:ui` checks approval and question areas separately and counts split approval as one action. |
| Check session switches, panel motion, reading position, composer interactions and long frame intervals. Plugin declarations receive focus and narrow layouts preserve Tab rings. | GUI CI always runs `test:workspace-ux` on Linux Chromium. Pre-review and CI select `test:navigation-cache` for `shell-transitions` and `test:plugin-detail-geometry` for `plugin-detail-geometry`. |
| Keep the active tab visible after selection, closing and resizing with native scrollbars, long labels and 14px or 18px text. | For matching shared UI, workbench and probe changes, `layout-physics` runs `test:cockpit-layout` in pre-review. Linux `gui-browser` runs it alongside `test:browser-runtime-ux`. The shell check covers region boundaries, the sidebar, tab strip, browser toolbar and composer button bounds, overlap and hit targets in three panes at 980×620. It records fonts and negative control evidence. |
| Reject disabling active Rust tests and adding bare ignores. Report new manual fixtures with reasons for review. Reject removal of the reading P0 file, higher total JS, existing entry or matching chunk limits, and removal of forbidden initial modules. | `make check-gate-delta CI_BASE=<base-commit>` (`pre-review` / `pre-push` / CI `early`). Missing bases and comparisons against HEAD fail. Use `make pre-review ARGS="--base origin/main"` to specify the target branch. `--files` checks only the selected scope. |
| Frozen `renderer/src/workbench.css` strict delete-only ratchet (both line count and zero added diff lines) | `clients/gui/scripts/gui-health.mjs` + `clients/gui/scripts/gui-health.test.mjs` (`ci-gui-health` / CI) |
| Host error codes mapped to user copy; `errorCopy.ts` screens raw errors, including type assertions, before display in details or copying (exceptions require `raw-error-ok: <reason>`) | `clients/gui/scripts/ui-honesty-lint.mjs` + `clients/gui/scripts/ui-honesty-lint.test.mjs` (`ci-gui-health` / CI) |
| UI copy length budgets, bilingual i18n coverage, and `.mjs`/`.cjs` test module boundaries for the GUI and `packages/browser-automation` | `clients/gui/scripts/copy-budget.mjs`, `clients/gui/scripts/verify-i18n.mjs`, `clients/gui/scripts/check-test-module-boundary.mts` (`ci-gui-health` / `verify:ci` / CI) |
| Transitional `legacy`/`compat` markers carry non-expired removal versions; scripts require executable entry points (Markdown and `test-manifest.json` do not count), new top-level standalone `*-smoke`/`*-probe`/`*-e2e`/`*-acceptance` scripts are forbidden (`R-SCRIPT-001` delete-only allowlist), and doc/workflow references stay aligned | `make check-transitional`, `make check-refs`, `scripts/check-docs.py`, `make workflow-lint` (`pre-push` / CI) |
| `PRODUCT.md` and `PRODUCT.en.md` must link to each other on the first line. The CI plan selects only the `early` group for changes limited to the root product and security documents, the Core, GUI and NSH `AGENTS.md` files and the development verification skill. | `scripts/check-docs.py`, `scripts/ci-scope.py` · `python3 -m unittest scripts.tests.test_ci_contracts` |
| Root workspace version stays synchronized across GUI `package.json`, root `Cargo.lock`, and standalone NSH `Cargo.lock` files | `python3 scripts/set-version.py --check` · `scripts.tests.test_ci_contracts` · `scripts.tests.test_release` (CI) |
| Pinned NSH CLI version and SHA-256 stay synchronized from `.github/workflows/nsh.yml` across workflows, check scripts, `shellInfo.nshVersion` test fixtures, platform patches, and standalone NSH `Cargo.toml`/`Cargo.lock` files | `make check-nsh-version` (`scripts/check-nsh-version.py` · `scripts/tests/test_check_nsh_version.py` · `pre-review` / CI `early`) |
| NSH Oxlint rejects forbidden GUI/package imports (`areal-nsh/no-gui-imports`), inline overrides of state classes, raw colors and palette classes. Counts of inline styles, numeric layout values and class/style overlaps can only decrease. Unknown classes fail the build. | `npm --prefix clients/nsh run lint` · `clients/nsh/verification/style-budget.json` · `clients/nsh/scripts/smoke.sh` (`nsh.sh build`) |
| Cross-language Host UUID parsing parity (Rust `uuid` and GUI shared contract vectors) | `schemas/host-uuid-contract-vectors.json` + `core/host/tests/uuid_contract_vectors.rs` + `clients/gui/renderer/src/host-uuid.test.ts` |
| Shared client conversation patches, shell deltas, subscription freshness and command receipt admission | `schemas/client-state-contract-vectors.json` · `cargo test -p areal-client-core --test client_state_contract_vectors` · `pnpm --dir clients/gui run test:unit` |
| Host↔Desktop lifecycle receipt settlement and bounded non-blocking private file reads | `schemas/host-lifecycle-contract-vectors.json` + `core/host/tests/lifecycle_contract_vectors.rs` + `clients/gui/scripts/desktop-owner.test.cjs` |
| Desktop Main, client Node and workbench Node cannot write Host lifecycle files or source handoff directories, or recreate the profile intent ledger | `scripts/check-architecture.py` (`host-lifecycle-writer`) + `scripts/tests/test_check_architecture.py` |
| One Main OS subscription, no reverse tool callbacks or duplicate shell projection, complete OS settings and bounded quit after Host loss | `scripts/check-architecture.py` (`desktop-os-events-only`), `check-desktop-ipc-freeze.cjs`, `make host-protocol-fast`, `test:service-connection`, `test:desktop-owner` |
| Separate desktop attachment, quit, original stop proof and package use checks | `test:desktop-owner`, `test:service-connection`, `test:host-quit`, `clients/gui/scripts/package-users.test.cjs`. Run `scripts/host-lifetime-smoke.py` manually for inherited owner lifetime and EOF cleanup. |
| Repair startup, offline install, both package scans and the four-second automated quit budget excluding draft decisions | `test:service-connection`, `test:script-units`, `test:ui-browser` |
| Pre-review diff-scoped fast check (hygiene, formatting, clippy, GUI static/copy/honesty/i18n/design-audit/terms, NSH manifest/smoke, and docs) | `make pre-review` (`scripts/pre-review.py`, `clients/nsh/scripts/smoke.sh`) |
| GUI tests declare Electron when their entry points launch it and run on the correct web or desktop platform | `make gui-manifest-fast` (pre-review, pre-push and CI for inventory, script or classification changes) |
| GUI build tasks must build imported workspace packages first | `make gui-manifest-fast`, staged snapshots, `pre-review` and `ci-gui-health` check transitive Vite+ dependencies |
| Portable suites isolate user data and Core. Per-check receipts only predict reuse. A push receipt requires a clean matching HEAD, merge base, selection scripts, platform, age and complete check set | `test-manifest.test.mjs` and `test_check_changed.py` check child environments and actual execution |
| Require individual results for plugin revocation, schedule cutover and bot failures, Vault contention, trajectory worker loss and Host crashes | Run `npm ci --ignore-scripts` and `make fault-matrix` from the repository root. Verify checks each result using verified nextest archives in the Linux `engine-1` and `runtime` shards (falling back to `host-1` when a narrowed PR does not schedule `runtime`). |
| Scripts stop only owned PIDs and isolate test data from live installations | `make check-fault-isolation-gates` scans `scripts/` and `clients/gui/scripts/` for executable `pkill`, `killall` and `ps \| grep \| kill` calls, writes and removals in `~/.areal` or `~/Library/Application Support/AReaL Harness GUI`, and symlinks into either directory. Read-only copies from these directories are allowed. PID ownership and runtime paths still require behavioral tests and review. |
| Admission receipts/`UNKNOWN` settlement, cross-instance ledger recovery, gesture start-token binding | Behavioral tests + review judgement ([REVIEW.md](../../REVIEW.md)) |

## Browser checks

Host loopback tests, `test:browser-contracts` and `test:browser-annotations` cover local pick authorization. `acceptance:mode-b` checks forms, password fields and page mutations. `test:browser-candidate` checks input recovery after rejection, selection, attachment and style trials.

Audit top-level tools separately from the 47 nested command names. The command suite uses real Core approval and checks replay rejection, safe locator input, held dialogs and guarded capture. 43 method names have a safe case. Raw evaluate, including Playwright and locator variants, and recordingStart, recordingStatus (including outputPath) and recordingCancel always fail closed. Owner confirmation for retiring these two groups remains pending before merge.

Run `test:automation --suite browser`, the observation privacy tests, `acceptance:mode-b`, `acceptance:headed` and the shared Host schedule smoke. Inspect the archive and test the isolated packaged launch separately.

## Browser operation coverage

The 42 original rows retain their names and order. There are 41 active rows and one profile row with an owner-approved retirement. Status, clearCache and clearAll remain active. The owner formally retired `importChrome`. It always refuses before accessing personal Chrome data. Page, annotation, attach and document refer to the browser-feasibility, browser-annotations, browser-attach and html-document suites. Electron refers to test:browser-candidate.

| # | Operation | Executor | Evidence |
|---|---|---|---|
| 1 | `setViewport` | `browser.page.command` | Resize to 400 × 600 at 1.5× · page |
| 2 | `show` | `browser.session.subscribe` | Decode and draw a JPEG · electron |
| 3 | `navigate` | `browser.page.command` | Commit a second address · page |
| 4 | `back` | `browser.page.command` | Return to the first entry · page |
| 5 | `forward` | `browser.page.command` | Restore the next entry · page |
| 6 | `reload` | `browser.page.command` | Reload with a fresh epoch · page |
| 7 | `stop` | `browser.page.command` | Stop pending navigation · page |
| 8 | `state` | `browser.session.subscribe` | Same page identity in the projection · electron |
| 9 | `external` | `browser.profile.query / profile.command` | Verify current web URL for the local opener · page |
| 10 | `devtools` | `browser.profile.query / profile.command` | Reject missing manage, block capture and resume on release · page |
| 11 | `openLink` | `browser.session.open` | Open fixture in an isolated target · electron |
| 12 | `release` | `browser.close` | Wait for cleanup confirmation · electron |
| 13 | `claim` | `browser.control` | Resume verified frame delivery to Agent · page |
| 14 | `takeover` | `browser.control` | Drain input on the original target · attach |
| 15 | `captureRegion` | `browser.capture` | Store a viewport PNG for the thread · electron |
| 16 | `captureElement` | `browser.capture` | Crop selected element · electron |
| 17 | `selectElement` | `browser.select` | Resolve a viewport CSS point · electron |
| 18 | `cancelElementSelection` | `browser.select` | Invalidate selection · electron |
| 19 | `checkElement` | `browser.check` | Check 120 × 60 rectangle · document |
| 20 | `endRegion` | `browser.annotation.command` | Consume capture and reject stale state · annotation |
| 21 | `beginStyleTrial` | `browser.annotation.command` | Bind the selected element · annotation |
| 22 | `applyStyleTrial` | `browser.annotation.command` | Apply a revision · annotation |
| 23 | `undoStyleTrial` | `browser.annotation.command` | Revert the edit · annotation |
| 24 | `redoStyleTrial` | `browser.annotation.command` | Reapply the edit · annotation |
| 25 | `styleTrialState` | `browser.annotation.query` | Read current revision · annotation |
| 26 | `captureStyleTrialAfter` | `browser.annotation.command` | Require capture grant for PNG · annotation |
| 27 | `clearStyleTrial` | `browser.annotation.command` | Release trial state · annotation |
| 28 | `newPage` | `browser.session.open` | Create a blank target · electron |
| 29 | `selectPage` | `browser.page.command` | Select the original tab · page |
| 30 | `subscribe` | `browser.session.subscribe` | Receive state and frames · electron |
| 31 | `unsubscribe` | `subscription.close` | Confirm subscription closure · page |
| 32 | `allowNextDownload` | `browser.transfer.command` | Bind next download to foreground page · page |
| 33 | `cancelFileHandoff` | `browser.transfer.command` | Revoke an unused intent · page |
| 34 | `cancelDownload` | `browser.transfer.command` | Cancel by ID, test active cancellation at provider · page |
| 35 | `authorizeFrameOrigin` | `browser.transfer.command` | Bind frame, origin and revision · page |
| 36 | `reloadFrameOrigin` | `browser.transfer.command` | Reload only authorized child · page |
| 37 | `revokeFrameOrigin` | `browser.transfer.command` | Detach the authorized frame · page |
| 38 | `hide` | `subscription.close` | Stop streaming without closing the page · electron |
| 39 | `multi-tab` | `browser.page.command` | Two tabs return to one · page |
| 40 | `openDocument / CSP` | `browser.transfer.command` | Reject traversal and render scoped HTML · document |
| 41 | `browserData / profiles` | `browser.profile.query / profile.command` | Active profile controls verified. Owner formally retired importChrome · page |
| 42 | `file handoff` | `browser.transfer.command` | One-shot native save permission. Panel confirmation remains an owner check · page |
