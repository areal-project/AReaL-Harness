[中文](0002-shared-browser-ownership.md) | **English**

# Shared browser execution ownership

**Status — Awaiting owner sign-off.**

Core owns approvals, tool history and thread media. Host BrowserService owns the workspace lease, connection and page identity, control epochs, grants and command receipts. Runtime supervises a pinned Chromium worker. Electron renders the authorized stream and sends requests through Host. Main retains application lifecycle, notifications and the safe OS opener. A lost provider stops dispatch. Recover the original receipt and preserve UNKNOWN if proof is missing.

## Trade-offs

Each workspace has a separate persistent profile. No data migrates automatically from the shared Electron profile. After draining activity, clearCache preserves sign-ins and clearAll removes this workspace’s site data. Host checks the profile generation and rejects stale writes. Local DevTools requires manage authority and exclusive human takeover. It pauses Agent actions, frames and capture. Releasing control closes DevTools and the target must be verified before resuming.

A healthy provider keeps scheduled browser tools available after the desktop disconnects. Host preserves the original Core connection, Turn, call, plan digest and fence through prepare, approval and one execution. Provider loss settles the run and removes unavailable tools from subsequent runs. Scheduled read-only describe remains discovery. An explicit ask-preset describe follows the approval path.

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
