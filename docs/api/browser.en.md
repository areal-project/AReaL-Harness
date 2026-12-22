[中文](browser.md) | **English**

# Browser v1 contract

New desktop tabs accept address input locally while showing a blank guide during startup. The draft belongs to one project, thread and open intent. Enter queues one navigation for the confirmed page and document generation. Switching threads or closing the panel cancels unsent navigation. An unconfirmed open retains the draft and refresh checks the original operation.

For the current deployment the Host caches executable checks by canonical path, device, inode, size, nanosecond modification and change times, mode and expected SHA-256. Standalone runtime inventory verification seeds the launch checks. Before each session open, profile query or profile command, the Host rechecks the files by handle and recomputes hashes on changes. Each new Rust worker independently verifies Node, the worker script and Chromium.

When the local interactive desktop opens a project session or confirms browser cleanup, the Host can ask the ready runtime to prepare a blank page. Each Host keeps at most one standby, with no control owner, Core lease or page subscription. The first matching workspace, project, principal and service generation can claim it. A failed probe before dispatch triggers a cold start. Standby expires 240 seconds after readiness, even on repeated hints. Project changes, stop or sleep, profile clearing, opening DevTools or a standalone window, and Host shutdown retire it.

After building Core and the GUI, run `AREAL_TEST_BIN_DIR="$PWD/target/debug" pnpm --dir clients/gui bench:browser-startup` for 30 sets of cold sessions, same-session tabs and new sessions claiming standby in isolated Electron. Timings from the plus click cover actual input, open acknowledgement, first frame paint and visible destination pixels. Worker READY includes delivery to the renderer.

After negotiating `browserInteractiveV1` on the same connection, the desktop sends one `mouse`, `wheel`, `key`, `insertText` or `resize` event using `browser.page.command` with `op=input`. Coordinates use CSS pixels. IME sends only committed text. Human interaction automatically requests `browser.control.take`, waits for in-flight work to drain, reads pending receipts by original command ID and uses the new fence. Layout changes do not take control. Events cannot carry scripts or arbitrary CDP methods.

Local interactive desktop subscriptions using `hybrid` receive the current HTTP(S) URL or `about:blank`, title, history capabilities and inspector status in `browser.updated.navigation`. For blob, data or oversized URLs (over 8192 bytes), the Host suppresses the URL and title while retaining history capabilities. The Host checks the stream and page fence and skips duplicate updates. Regular subscriptions and command receipts omit this field. Closing Developer Tools resumes the paused preview.

**Local human discovery.** With `browserTransferV1`, two closed operations on `browser.transfer.command` require a current human-owned fence, `userIntent: true`, local workbench authorization and a fresh command ID. `discoverFrames` reports up to 64 direct cross-origin child frames. Each row contains only `frameId`, the exact HTTP(S) origin, `revision` and `documentGeneration`. Authorization, reload and revocation bind the selected row. `registerDocument` accepts a workspace-relative HTML path and an explicit `exactHtml` or `workspaceDirectory` scope. It returns an opaque `documentRef` for this project, thread and fence. Absolute paths, traversal, symlinks, changed files and entries above 20 MiB fail closed. `openDocument` retains the MIME allowlist and CSP. Neither operation is available to Agent tools or paired devices.

The workspace observes state independently and closes only the frame subscription when hidden. Subscription snapshots and `browser.updated` events for tab changes may include `pages` for the same revision. These page references let clients follow tabs created, selected or closed by an agent.

**BrowserService.** After negotiating `browserServiceV1`, create with `browser.session.open` and obtain an atomic snapshot with `browser.session.subscribe`. Consume `browser.updated` in sequence and resubscribe on gaps or `browser.invalidated`. Use `subscription.close` on the same connection. An explicitly authorized `browser.control.take` reaches human ownership after drain. Then `browser.capture` returns a thread PNG media reference, `browser.select` picks from that capture or cancels, and `browser.check` verifies geometry in the same document. Use the latest fence with `browser.control.release` or `browser.close`. Unconfirmed cleanup stays UNKNOWN.

The [Host](host.en.md) negotiates each method group. The [schema](../../schemas/areal-host-protocol-v1.json) defines closed operations.

| Method | Op |
| --- | --- |
| `browser.page.command` | setViewport, navigate, back, forward, reload, stop, selectPage, createTab, closeTab |
| `browser.annotation.command` | endRegion, beginStyleTrial, applyStyleTrial, undoStyleTrial, redoStyleTrial, captureStyleTrialAfter, clearStyleTrial |
| `browser.annotation.query` | styleTrialState (fence, trialId) |
| `browser.transfer.command` | discoverFrames, registerDocument, allowNextDownload, cancelFileHandoff, cancelDownload, authorizeFrameOrigin, reloadFrameOrigin, revokeFrameOrigin, openDocument, fileHandoff |
| `browser.profile.command` | clearCache, clearAll, importChrome, external, devtools, standalone |
| `browser.profile.query` | status (projectId, serviceGeneration) |

A local desktop can explicitly request `standalone` for a separate sign-in window with the same permissions as `devtools`. Hidden sessions require a single tab. After confirmed exit the browser reopens its address with the same profile, advancing the page, document and control generations by one. Unsaved forms are lost. An existing window is activated in place.

Host derives the op, permissions and target identity from validated input and journals them with the semantic digest and admitted grant revision. Reads require observe and view. Writes also require submit and browse. Frames and captures including style trials require capture. Clearing requires manage. DevTools requires local human control and manage. Duplicate requests and recovery enforce the union of admitted and current requirements on the original target. Revocation blocks sensitive results. Missing evidence leaves the outcome UNKNOWN without redispatch.

Pageless status returns target, profileGeneration and busy. Clear commands carry the project, service generation, profileId and expectedProfileGeneration. Host looks up the original command for the principal and project before testing the writable generation. Changed inputs yield ID_CONFLICT. Success requires matching commandId, method, op and target (projectId, serviceGeneration, workspaceId, providerGeneration, profileId), accepted admissionState, false submissionUnknown and true completed. previousProfileGeneration must match the requested generation and profileGeneration must advance by exactly one. External opening and DevTools still require a page fence.

Core owns approvals, tool history and thread media. Host BrowserService owns the workspace lease, connection and page identity, control epochs, grants and command receipts. Runtime supervises a pinned Chromium worker. Electron renders the authorized stream and sends requests through Host. Main retains application lifecycle, notifications and the safe OS opener. A lost provider stops dispatch. Recover the original receipt and preserve UNKNOWN if proof is missing.

The managed runtime partitions persistent profiles by workspace, project and principal. Older shared workspace profiles lack project and principal ownership and remain on disk. Users sign in again on first use of a new partition. After draining activity, clearCache preserves sign-ins and clearAll removes the current partition’s site data. Host checks the profile generation and rejects stale writes. Local DevTools requires manage authority and exclusive human takeover. It pauses Agent actions, frames and capture. Releasing control closes DevTools and the target must be verified before resuming.

To remove shared sign-ins from an older managed runtime, quit the app, Host and all associated Chromium processes. Get consent from everyone who shared this workspace. Set `home` to the original Host data root and `workspace` to the original workspace path. Run this Python 3 snippet as the original OS user. It locates the old directory using the Host identity and the `local-desktop` domain and checks the directory lock.

```python
import fcntl, hashlib, json, os, stat
from pathlib import Path

home = Path("~/.areal").expanduser().resolve(strict=True)
workspace = Path("/absolute/path/to/workspace").resolve(strict=True)
host = json.loads((home / "host/identity.json").read_text())
uid = os.geteuid()
key = json.dumps([uid, host, str(workspace), "local-desktop"],
                 ensure_ascii=False, separators=(",", ":")).encode()
directory = home / "browser" / ("workspace-" + hashlib.sha256(key).hexdigest())
for path in (directory.parent, directory):
    info = path.lstat()
    if path.resolve(strict=True) != path or info.st_uid != uid or info.st_mode != (stat.S_IFDIR | 0o700):
        raise SystemExit("Unexpected profile path or permissions")
fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
if os.path.lexists(directory / "data/SingletonLock"):
    raise SystemExit("Chromium lock present")
print(directory)
```

Stop if the script reports an error. Verify the printed path, keep Host offline, move only that single directory to the trash and empty it. The old directory may contain cookies and site tokens. Use `clearAll` for the current partition.

## Local HTML documents

An authorized local human can register a relative HTML file within the canonical project and thread workspace. Host rejects symlinks and traversal, verifies file identity and limits the entry to 20 MiB. The opaque documentRef binds the target and generation. exactHtml and workspaceDirectory enforce MIME, private headers and CSP. Agent approval is separate and bound to the file digest. No arbitrary file URL or destination is exposed. A one-shot download requires foreground focus and human path selection. Cancel, lost focus, changed tabs, unavailable native selection and transfers above 64 MiB abort with temporary data removed.

## Observation and approval

Observe follows AX child order, taints anonymous ancestors and filters fields and their descendants before budgeting and deduplication. The only heading or Ref exception requires an approved, unexpired native GET form on the same page and epoch. Origin, path, every parameter name, value, multiplicity and the submitted control must match. POST, password and OTP fields, ambiguous matches, changed targets, classification failure and interrupted control or navigation stay redacted. Values and URL queries remain private. Isolated checks cover frames and shadow roots before and after preview, tool, region, element and style-trial captures. Sensitive fields, transient changes, unreadable content or timeouts produce no bytes, blob or cached pixels. Text exceptions grant no pixels.

For an explicit element pick, selected element capture or style trial capture, the desktop may include `userIntent: true` on `browser.capture` (only `viewport` and `element`) or `captureStyleTrialAfter`. Host verifies the desktop tickets for both the page creator and the current connection, `browserInteractiveV1`, human control fence and capture grant. It binds authorization to the command and rechecks permissions on receipt reads. Ordinary forms and sensitive keywords are allowed for that request. The viewport PNG saved to the thread may include visible form contents. Password inputs, fields marked for password, one-time code, card number or card security code autofill, CSS-masked inputs, closed shadow roots, unreadable frames, DOM changes during capture and timeouts still block capture. Agent, paired device, remote and other captures retain the full form and keyword checks.

Audit top-level tools separately from the 47 nested command names. The command suite uses real Core approval and checks replay rejection, safe locator input, held dialogs and guarded capture. 43 method names have a safe case. Raw evaluate, including Playwright and locator variants, and recordingStart, recordingStatus (including outputPath) and recordingCancel always fail closed. Owner confirmation for retiring these two groups remains pending before merge.

A healthy provider keeps scheduled browser tools available after the desktop disconnects. Host preserves the original Core connection, Turn, call, plan digest and fence through prepare, approval and one execution. Provider loss settles the run and removes unavailable tools from subsequent runs. Scheduled read-only describe remains discovery. An explicit ask-preset describe follows the approval path.

## 10. Existing Threads and Core extensions

`areal/thread/tools/attach` and `areal/thread/observe` are implemented in source. Discover observation through the `areal/capabilities` method list and `features.atomicObserve`; discover attachment through `features.browserToolAttachment` and `browserToolBundles`. Existing fixed Codex compatibility definitions stay unchanged. On reconnect or open, the GUI calls `areal/thread/observe` first to restore the authoritative Core projection; an older Core that does not advertise it reports unsupported rather than rebinding through `thread/resume`. The next explicit send while idle can append the fixed bundle, and the first Core-approved `describe` binds the Page. `thread/resume` cannot be used to steal a host or rewrite history; Core still checks host conflicts. An observer's tool reply cannot complete the bound host's call, and page operations are never replayed from a URL or cached event.

| Method | Request | Meaning |
|---|---|---|
| areal/thread/tools/attach | requestId, threadId, expectedToolsetRevision, bundleId=areal.browser.v1 | Trusted interact+tools client; idle Thread; atomic append-only deployed bundle and current host binding; conflict on different same-name schema; idempotent |
| areal/thread/observe | threadId | Atomic snapshot plus deltas with observe permission, without ToolHost rebinding; existing resume semantics unchanged |

`Thread.toolsetRevision` is optional and defaults to 0 for older Threads. Core defines the fixed `areal.browser.v1` bundle; the request carries no tool schema. Attachment returns `threadId`, `toolsetRevision`, and `bundleId`. The same principal, method, `requestId`, and input replay the original durable Thread receipt; changed input conflicts. Busy or archived Threads, stale revisions, a same-name different definition, or another live host holding existing client tools conflict. An empty client toolset can bind a trusted browser attachment while its shared creation connection remains online. Existing `dynamicTools` entries and history remain intact. Attachment neither ends nor starts a Turn. Business tools can be replaced separately through the [tool host update API](core.en.md#dynamic-tools).

After commit, Core emits `areal/thread/tools/attached` with `threadId`, the new `toolsetRevision`, and the complete `dynamicTools` array. The GUI projects that authoritative event onto an open Thread, and an older snapshot cannot undo the newer toolset. Tool callbacks remain checked by the bound Core host and native page claim, not a potentially stale GUI projection.

The Host BrowserService executes only `browser_v1`. A Thread with other existing client dynamic tools allows attachment only on the same live original host connection. Once that host disconnects, rebinding to a GUI callback that cannot execute those tools is refused. Their definitions and history remain readable.

When Core restores an older Thread, it removes recognized retired desktop computer tools and callbacks marked as external computer control from the active toolset and advances its revision. Original Turns and receipts remain readable.

An executable Side Chat inherits the source Thread's live `browser_v1` connection when it belongs to the same authenticated identity. With no such binding, the Side starts with an empty client toolset and can later attach the browser through the guarded attachment operation. Callbacks carry the Side's own Thread and Turn identities.

Storage version increases from 12 to 13. The new Core reads older Threads with revision 0. Older Core binaries reject version 13 records; back up data and use a Core that understands version 13 rather than editing the version field or dropping tool history. An older Core without the capability reports Browser unavailable.

New Browser-capable GUI Threads register the fixed dispatcher; older Threads append the fixed bundle on the next explicit send while idle, without a manual activation switch. CLI/TUI use observe rather than becoming an Electron driver. Authorized submissions to a GUI-hosted Thread retain that host. With no GUI, Browser is unavailable rather than a new Chrome. Child agents do not inherit parent browser control by default.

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

## Prefetch and offline import

Local Electron prepares a missing runtime by default after startup. Disable this in Browser settings or set `AREAL_DISABLE_BROWSER_PREFETCH=1` before launch. Only the verified desktop can use [the Host prefetch trigger](host.en.md) when status reports `canPrefetch: true`. It shares the download, progress and cancellation with manual installation. Background preparation opens no page. CLI, paired and remote clients have no automatic trigger.

Run `areal-harness browser runtime status` locally. Explicitly run `areal-harness browser runtime install` to use the HTTPS directory compiled into Host or pass `--mirror <url>` for a mirror serving files directly. Offline, run `areal-harness browser runtime import --archive <path> --descriptor <path>`. Pass the active `operationId` to `areal-harness browser runtime cancel --operation-id <id>`. Use `areal-harness browser runtime prune` to clear unused older versions while keeping pinned and leased ones. The CLI operates independently of Electron.

The `phase` is missing, installing, verified, starting, ready or draining. Inspect `reason`, `restartRequired`, `digest`, `version`, `received`, `bytes`, `expandedBytes` and `installedVersions`. Sizes are estimates until descriptor verification. Noninteractive browser requests with a missing runtime report `dependency_missing`, `prefetch` and the local installation command.
