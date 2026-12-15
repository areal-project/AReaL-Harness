[中文](browser.md) | **English**

# Shared Browser: a joint GUI and Harness environment

Workspace Chromium runs headless by default. The verified desktop sizes the CSS viewport to the sidebar at 2× scale, keeps only the latest motion JPEG and requests a lossless PNG after about 140 ms without changes. Idle views emit no duplicates. Human frames are acquired separately from protected captures. Explicit DevTools handoff requires a single tab. After confirmed shutdown it starts a visible window with the same workspace profile, reloads the address and advances page, document and control generations. Unsaved form state may be lost.

Core owns approvals, tool history and thread media. Host BrowserService owns the workspace lease, connection and page identity, control epochs, grants and command receipts. Runtime supervises a pinned Chromium worker. Electron renders the authorized stream and sends requests through Host. Main retains application lifecycle, notifications and the safe OS opener. A lost provider stops dispatch. Recover the original receipt and preserve UNKNOWN if proof is missing.

Each workspace has a separate persistent profile. No data migrates automatically from the shared Electron profile. After draining activity, clearCache preserves sign-ins and clearAll removes this workspace’s site data. Host checks the profile generation and rejects stale writes. Local DevTools requires manage authority and exclusive human takeover. It pauses Agent actions, frames and capture. Releasing control closes DevTools and the target must be verified before resuming.

A healthy provider keeps scheduled browser tools available after the desktop disconnects. Host preserves the original Core connection, Turn, call, plan digest and fence through prepare, approval and one execution. Provider loss settles the run and removes unavailable tools from subsequent runs. Scheduled read-only describe remains discovery. An explicit ask-preset describe follows the approval path.

## Capture and file access

Observe follows AX child order, taints anonymous ancestors and filters fields and their descendants before budgeting and deduplication. The only heading or Ref exception requires an approved, unexpired native GET form on the same page and epoch. Origin, path, every parameter name, value, multiplicity and the submitted control must match. POST, password and OTP fields, ambiguous matches, changed targets, classification failure and interrupted control or navigation stay redacted. Values and URL queries remain private. Isolated checks cover frames and shadow roots before and after preview, tool, region, element and style-trial captures. Sensitive fields, transient changes, unreadable content or timeouts produce no bytes, blob or cached pixels. Text exceptions grant no pixels.

An authorized local human can register a relative HTML file within the canonical project and thread workspace. Host rejects symlinks and traversal, verifies file identity and limits the entry to 20 MiB. The opaque documentRef binds the target and generation. exactHtml and workspaceDirectory enforce MIME, private headers and CSP. Agent approval is separate and bound to the file digest. No arbitrary file URL or destination is exposed. A one-shot download requires foreground focus and human path selection. Cancel, lost focus, changed tabs, unavailable native selection and transfers above 64 MiB abort with temporary data removed.

Audit top-level tools separately from the 47 nested command names. The command suite uses real Core approval and checks replay rejection, safe locator input, held dialogs and guarded capture. 43 method names have a safe case. Raw evaluate, including Playwright and locator variants, and recordingStart, recordingStatus (including outputPath) and recordingCancel always fail closed. Owner confirmation for retiring these two groups remains pending before merge.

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

## First use

The slim desktop app, NSH and CLI share the local Host's digest, installation lock and provider. Preview and browser settings show runtime status. Once the local Electron shell has painted, startup has completed and a project is connected, an idle task checks status. **Settings → Browser → Prepare browser automatically** defaults to on. Turn it off or launch with `AREAL_DISABLE_BROWSER_PREFETCH=1` to prevent background downloads. Isolated smoke profiles also default to off. Changing this preference does not cancel an active installation. Use Cancel installation in the panel.

Only the current writable desktop ticket may request `browser.runtime.install` with `{ "trigger": "desktopPrefetch" }`. Host checks the compiled pin and HTTPS source before downloading. A ready runtime, missing configuration or a prior failure or cancellation needs no automatic download. An explicit download joins the same operation. The installer retries transport and server failures up to three attempts before receiving a body. There is no UI retry loop or automatic page launch. Open the panel to retry manually or import offline.

An explicit page request keeps its workspace, thread, action and URL while installation finishes. Leaving the context, closing the panel or cancelling invalidates it. The renderer consumes it once before requesting a page, never repeats an uncertain open and reports connection only after drawing a frame. Background activation leaves focus alone. NSH, CLI and paired clients still require manual installation where authorized. Remote gateways, tool discovery, chat and schedules cannot trigger a download. The task catalog lacks a static tool dependency marker, so `schedulePreflight` conservatively warns about enabled schedules in the project. Web users should contact a local administrator.
