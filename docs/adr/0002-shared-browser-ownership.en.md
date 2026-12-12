[中文](0002-shared-browser-ownership.md) | **English**

# Shared browser execution ownership

**Status — The desktop path remains the default. The Host candidate is limited to isolated verification.**

Core owns approvals, tool results and history. Electron Main still owns desktop pages by default. Host forwards calls through the original attachment and dedicated Core connection. In an isolated candidate deployment, Host BrowserService exclusively holds the selected project's browser lease and manages pages, control epochs and command receipts. The supervisor owns the private profile, page operations and exit evidence. Provider loss stops dispatch. Never fall back to Main or replay an uncertain action.

## Trade-offs

Scheduled runs can exercise handover without a desktop process. Observation connections remain independent of the tool lease. The candidate uses a supervised provider contract fixture. Real Chromium command transport and desktop cutover still need acceptance. The old shared Electron profile and cookies are never copied, deleted or automatically migrated. Each workspace requires fresh authorization and sign-in.

Related: [spec](../design/browser.en.md), [contract](../api/browser.en.md).
