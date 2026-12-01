[中文](bot-connectors-and-ux-parity.md) | **English**

# Declarative Bot Service Connectors and Desktop/Web UX Architecture

## Background & Goals

The Bots workbench (shared across Desktop and Web via the same Renderer and Host protocol) connects to a user-configured external `bot-gateway`. To keep the open-source repository free of hardcoded internal products while allowing authorized private or enterprise integrations to work seamlessly after login, the system uses a **Gateway Descriptor** architecture:

1. **Unified Service Connectors & 0-Token Async Watches**: The Host acts purely as a guarded thin proxy forwarding `/api/v1/oauth-connectors` (catalog), `/api/v1/oauth-connectors/{provider}` (state/disconnect/connect/scopes), and `/api/v1/bots/{id}/tool-ops` (tool operations and async watches), without hardcoding any specific vendor or internal platform.
2. **Authorization Isolation & Zero-Leak Empty State**: Connector definitions, custom tool display labels (`toolLabels`), and connector-dependent quick templates (`quickTemplates`) are returned by `bot-gateway` only after authentication and filtered by user/organization authorization. When signed out or when the gateway returns an empty connector list, both Desktop and Web hide the Platform Services section, create-bot connector badges, and Inspector connector rows—showing only generic capabilities (Personal Computers, Knowledge, Schedules).
3. **Shared UX & Strict Security Boundaries**: Desktop and Shared Web share the same declarative connector card, layered error formatting, and strict HTTPS external-link validation without widening Electron IPC or allowing custom URL schemes.

---

## 1. Host Routing & Security Boundaries

The Host (`core/host/src/bots/store.rs`) allowlists connector routes after strict percent-decoding and canonical path validation:

| Route | Method | Responsibility |
| --- | --- | --- |
| `/api/v1/oauth-connectors` | `GET` | Fetch authorized connector descriptors, optional tool labels, and quick templates (supports `?verify=1`) |
| `/api/v1/oauth-connectors/{provider}` | `GET` / `DELETE` | Fetch single connector state (`?verify=1`) or disconnect (`provider` must match `^[a-z0-9][a-z0-9_-]{0,63}$`) |
| `/api/v1/oauth-connectors/{provider}/connect` | `POST` | Start OAuth flow or submit a Personal Access Token (PAT) |
| `/api/v1/oauth-connectors/{provider}/scopes` | `PATCH` | Update per-connector capability toggles |
| `/api/v1/bots/{id}/tool-ops` | `GET` | Fetch tool operations and async watches (supports `?provider=...`) |
| `/api/v1/bots/{id}/tool-ops/watches/{watchId}/check` | `POST` | Trigger an immediate async watch status check |
| `/api/v1/bots/{id}/tool-ops/watches/{watchId}` | `DELETE` | Stop an async watch |

Security invariants:
- **Auth Epoch Fencing (`expectedAuthEpoch`)**: PAT submission, OAuth initiation, scope updates, and disconnects carry the active `authEpoch`; stale cross-account writes are rejected inside the Host lock before reaching upstream.
- **No Secret Reflection**: Reflected PAT tokens in upstream error payloads are redacted in both Host and Renderer and never enter logs, CommandLedger receipts, or UI error state.
- **Strict HTTPS External Links**: `tokenPageUrl` and `pendingAuth.verificationUrl` accept only `https://` or exact loopback `http://` (`localhost`, `127.0.0.1`, `[::1]`) with no userinfo; custom URI schemes are rejected.

---

## 2. Gateway Descriptor Contract (`GET /api/v1/oauth-connectors`)

After authenticating the user, `bot-gateway` returns:

```json
{
  "connectors": [
    {
      "provider": "example-git",
      "authMode": "pat",
      "title": "Code Host",
      "shortLabel": "Code Host",
      "icon": "code",
      "disconnectedDescription": "Bind a personal access token to read repositories and open pull requests.",
      "connectedDescription": "Repository access enabled; pull requests require approval.",
      "authGuide": "Complete sign-in in your browser:",
      "disconnectTitle": "Disconnect Code Host?",
      "disconnectDescription": "Clears the encrypted token on the gateway.",
      "disconnectConfirmLabel": "Disconnect",
      "scopeHeading": "Authorized scopes",
      "scopeOptions": [
        { "key": "repo_read", "label": "Read repositories", "description": "Allow read-only queries." }
      ],
      "tokenPageUrl": "https://git.example.com/settings/tokens",
      "tokenPageLabel": "Generate PAT",
      "tokenPlaceholder": "Paste Personal Access Token",
      "tokenHelperText": "Stored encrypted on the gateway server:",
      "grantLabel": "Code Host",
      "supportsExternalThreads": false,
      "state": {
        "provider": "example-git",
        "authMode": "pat",
        "available": true,
        "status": "disconnected",
        "scopes": [],
        "pendingAuth": null
      }
    }
  ],
  "toolLabels": {
    "example_create_pr": "Prepare pull request approval"
  },
  "quickTemplates": [
    {
      "key": "repo-assistant",
      "title": "Code Assistant",
      "subtitle": "Track pull requests and repository updates",
      "shape": "cloud",
      "color": "#0A84FF",
      "requiresConnector": "example-git"
    }
  ]
}
```

### Contract Details
- **`authMode`**: Supports `oauth_device` (device code + verification URL + copy fallback), `oauth_browser` (browser redirect + open/copy/check controls), and `pat` (inline password field + optional `tokenPageUrl`).
- **`icon`**: Restricted to the built-in semantic icon enum (`chat` | `code` | `deploy` | `eval` | `cloud` | `plug`); raw remote SVGs are never rendered.
- **`state` (optional inline)**: Embedding current state avoids N+1 fetches; if omitted, the client falls back to `GET /api/v1/oauth-connectors/{provider}`.
- **`toolLabels` (optional)**: Held in memory for the active signed-in session only and cleared on logout or account switch.
- **`quickTemplates` (optional)**: Merged with generic built-in templates (`research`, `watch`, `digest`); templates with `requiresConnector` appear only when that connector is present in the user's catalog.

---

## 3. State Consistency & UX Convergence

1. **Monotonic Versioning**: `useBotsWorkspace` tracks per-provider version counters so stale `GET` or catalog responses never overwrite newer mutations or `connector.updated` WebSocket frames; async watches merge monotonically by `revision` / `updatedAt`.
2. **Dynamic Visibility**: `BotServicesView`, `BotInspectorPane`, and `CreateBotCeremonyForm` derive every connector row and badge from `connectorDescriptors`, hiding external platform UI completely when empty.
3. **Server-Driven Approvals & Quiet Progress**: Approval cards consume structured `presentation` metadata (`provider`, `providerLabel`, `tone`, `icon`, `tagLabel`, `summaryFields`, `warnings`), and `BotApprovalInbox` dynamically builds filter chips from active pending items.
