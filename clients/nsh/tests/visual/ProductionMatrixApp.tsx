import { chatWriteCapabilities } from "../../transports/localHostTransport";
import { host, mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell, createThreadPersistenceStore } from "../../app-shell/AppShell";
import type { WorkbenchHost } from "../../app-shell/contracts";
import { Viewport, type Request } from "../../features/browser/viewport";
import type { ShellFrame } from "../../features/chat/types";
import type { TerminalPane } from "../../features/terminal/TerminalPane";
import { WINDOW_BACKDROP } from "../../ui-kit/design";

export type ProdScenario =
  | "offline"
  | "empty"
  | "chat"
  | "unknown"
  | "chinese"
  | "side-active"
  | "side-diagnostic"
  | "blocked-chat"
  | "changes-diff"
  | "terminal-running";

const SAMPLE_CODE = [
  "export function selectVisibleRows(rows: readonly Row[], viewport: Bounds): Row[] {",
  "  return rows.filter((row) => row.bottom > viewport.top && row.top < viewport.bottom);",
  "}",
  "",
  "const visible = selectVisibleRows(messages, contentBounds);",
  "console.log(visible.map((row) => row.key));",
].join("\n");

const SAMPLE_REVIEW_FILES = [
  {
    path: "clients/nsh/app-shell/AppShell.tsx",
    additions: 14,
    deletions: 3,
    hunks: [
      {
        oldStart: 1490,
        oldLines: 3,
        newStart: 1490,
        newLines: 6,
        lines: [
          { kind: "context" as const, text: "        <TitleBar" },
          { kind: "context" as const, text: '          testID="workspace.titlebar"' },
          { kind: "del" as const, text: "          paddingLeft: 12," },
          {
            kind: "add" as const,
            text: "          paddingLeft: workspaceHeaderPaddingLeft({",
          },
          { kind: "add" as const, text: "            sidebarVisible: sidebarVisible()," },
          { kind: "add" as const, text: "            windowMode: windowState()?.mode," },
          { kind: "add" as const, text: "          })," },
        ],
      },
    ],
  },
  {
    path: "clients/nsh/features/browser/address.ts",
    additions: 28,
    deletions: 6,
    hunks: [
      {
        oldStart: 12,
        oldLines: 1,
        newStart: 12,
        newLines: 2,
        lines: [
          { kind: "del" as const, text: "export function validateBrowserUrl(raw: string) {" },
          { kind: "add" as const, text: "export function normalizeBrowserAddress(raw: string) {" },
          {
            kind: "add" as const,
            text: '  const candidate = /^https?:\\/\\//i.test(value) ? value : (local ? "http://" : "https://") + value;',
          },
        ],
      },
    ],
  },
];

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

export function createProductionAdapter(scenario: ProdScenario): WorkbenchHost {
  const blocked = scenario === "blocked-chat";
  const isDiagnostic = scenario === "side-diagnostic" || blocked;
  const ticket = {
    principal: blocked || scenario === "chat" ? "local-desktop" : "prod-visual-user",
    executableVersion: "0.1.42",
    executableDigest: "desktop-build", packagedDigest: "preview-build",
  };
  const chat = chatWriteCapabilities(ticket, true, method => !blocked || method !== "session.send");
  const baseAuthority = {
    hostId: "prod-visual-host",
    principal: ticket.principal,
    capabilities: {
      ...chat,
      canInterrupt: true,
      canApprove: true,
      canLoadHistory: false,
      canCheckReceipt: true,
      canManage: !isDiagnostic,
      canManageSurface: !isDiagnostic,
      canSurfaceBootstrap: !isDiagnostic,
      canSideRead: !isDiagnostic,
      canSideSubmit: !isDiagnostic,
      canWatchSide: !isDiagnostic,
      canTerminal: true,
      canRestartHostWhenIdle: ticket.principal === "local-desktop",
      diagnostic: chat.hostRestartRequired
        ? "Restart Host when idle"
        : undefined,
      unavailableFeatures: isDiagnostic ? ["Management windows"] : [],
    },
  };

  if (scenario === "offline") {
    return {
      authority: () => undefined,
      httpOrigin: () => null,
      connectionIdentity: () => null,
      subscribeShell: async () => {
        await Promise.resolve();
        throw new Error("connect ECONNREFUSED 127.0.0.1:41901");
      },
      openThread: async () => {
        throw new Error("offline");
      },
      sendTurn: async () => {
        throw new Error("offline");
      },
      checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
      onSessionEvent: () => () => {},
      close: () => {},
    };
  }

  const firstTitle =
    scenario === "chinese"
      ? "分析模型配置可获取但保存后应用报错的原因"
      : "Refactor NSH desktop chrome";

  const projects =
    scenario === "empty"
      ? [
          {
            projectId: "proj-areal",
            name: "AReaL-Harness",
            serviceGeneration: "svc-1",
            summaries: { items: [] },
          },
        ]
      : [
          {
            projectId: "proj-areal",
            name: "AReaL-Harness",
            serviceGeneration: "svc-1",
            summaries: {
              items: [
                {
                  id: "thread-chrome",
                  name: firstTitle,
                  updatedAt: 4000,
                },
                {
                  id: "thread-review",
                  name: "Review Host ticket auth parity",
                  updatedAt: 3000,
                  activity: "needsYou",
                },
                {
                  id: "thread-bench",
                  name: "Stream 64 KiB rendering benchmark",
                  updatedAt: 2000,
                  activity: "working",
                },
                {
                  id: "thread-release",
                  name: "Signed Dogfood bundle verification",
                  updatedAt: 1000,
                },
              ],
            },
          },
          {
            projectId: "proj-design",
            name: "Design-System",
            serviceGeneration: "svc-2",
            summaries: {
              items: [
                {
                  id: "thread-tokens",
                  name: "Align light & dark surface tokens",
                  updatedAt: 1500,
                },
                {
                  id: "thread-empty",
                  name: "Calm empty state copy review",
                  updatedAt: 900,
                },
              ],
            },
          },
        ];

  const turns = [
    {
      id: "turn-1",
      status: "completed" as const,
      items: [
        {
          id: "u1",
          type: "userMessage",
          text: "Can you align the macOS window chrome, sidebar hierarchy, and transcript reading column with our desktop Workbench?",
        },
        {
          id: "a1",
          type: "agentMessage",
          text: [
            "### Desktop chrome & reading layout",
            "",
            "I updated the production window shell so the title bar, sidebar, and reading column follow the same visual hierarchy:",
            "",
            "- **Unified 46pt title bar** with native macOS traffic light inset and window drag support",
            "- **Calm navigation rail** with project folders, status dots, and a single `Settings` footer entry",
            "- **768pt centered reading column** with soft-wrapped code blocks and hover-only actions",
            "",
            "```ts",
            SAMPLE_CODE,
            "```",
          ].join("\n"),
        },
      ],
    },
    {
      id: "turn-2",
      status: "completed" as const,
      items: [
        {
          id: "u2",
          type: "userMessage",
          text: "Great — keep Find hidden until Cmd+F and only show receipt recovery when a send is unconfirmed.",
        },
        {
          id: "a2",
          type: "agentMessage",
          text: "Done. The in-thread search bar now opens on demand with `⌘F`, and the composer stays clean unless an in-flight message requires receipt verification.",
        },
      ],
    },
  ];

  if (host?.params?.rail) turns.splice(1, 0, {
    id: "middle", status: "completed",
    items: [{ id: "middle-question", type: "userMessage", text: "Keep the existing navigation shortcuts." }],
  });

  const sideTurns = [
    {
      id: "side-turn-1",
      status: "completed" as const,
      items: [
        {
          id: "su1",
          type: "userMessage",
          content: [{ type: "text", text: "Why does the collapsed title bar need an 88pt left inset?" }],
        },
        {
          id: "sa1",
          type: "agentMessage",
          text: [
            "On macOS with `controlsOffset: { x: 14, y: 15 }`, the three traffic-light buttons occupy the first **~74pt** of the top-left corner.",
            "",
            "- Expanding the inset to **88pt** keeps the sidebar toggle and thread title cleanly clear of the green zoom button.",
            "- In fullscreen mode the inset returns to `12pt`.",
          ].join("\n"),
        },
      ],
    },
  ];

  return {
    authority: () => baseAuthority,
    restartHostWhenIdle: async () => "staleUnsettledOperation",
    httpOrigin: () => "http://127.0.0.1:41901",
    connectionIdentity: () => ({ connectionId: "conn-prod-1", generation: "gen-prod-1" }),
    subscribeShell: async (listener: (frame: ShellFrame) => void) => {
      await Promise.resolve();
      listener({
        connectionId: "conn-prod-1",
        gatewayGeneration: "gen-prod-1",
        subscriptionId: "shell-prod-1",
        sequence: 1,
        snapshot: {
          projects,
          navigation: [],
        },
      });
    },
    openThread: async (projectId, threadId) => ({
      identity: {
        connectionId: "conn-prod-1",
        gatewayGeneration: "gen-prod-1",
        subscriptionId: `sub-${threadId}`,
        projectId,
        serviceGeneration: projectId === "proj-areal" ? "svc-1" : "svc-2",
        threadId,
        sequence: 1,
      },
      writable: true,
      access: { kind: "live" },
      snapshot: {
        thread: {
          id: threadId,
          updatedAt: 4000,
          turns,
          desktop: {
            configuration: {
              revision: 1,
              readOnly: false,
              model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
              options: { permissionPreset: "autoReview" },
            },
            interactions: [],
          },
        },
        history: { view: "own", complete: true },
      },
    }),
    actions: () => ({
      body: async () => { throw Error("No detail"); },
      preview: async () => { throw Error("No media"); },
      files: async () => { throw Error("No review"); },
      decisionReceipt: async () => "unknown",
      history: async () => ({ snapshotId: "s-1", complete: true, nextCursor: null, data: [] }),
      fragment: async () => ({ snapshotId: "s-1", complete: true, nextCursor: null, data: [] }),
      interrupt: async () => {},
      review: async () => {
        throw new Error("no review");
      },
      respond: async () => {},
      models: async () => [
        { providerId: "anthropic", modelId: "claude-sonnet-4" },
        { providerId: "openai", modelId: "gpt-5.4" },
      ],
      configure: async () => {},
      upload: async () => {
        throw new Error("upload stub");
      },
    }),
    sendTurn: async () => {
      if (scenario === "unknown") {
        throw new Error("socket_eof_after_admission");
      }
      return { outcome: "accepted", turnId: "15650dc3-f533-4df6-8460-0123de9cca1e" };
    },
    checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
    sideCapabilities: async () => ({ sideExecutableV2: false }),
    sideCommand: async <T,>(params: Record<string, unknown>): Promise<T> => {
      const req = params.request as { operation?: string } | undefined;
      if (req?.operation === "list") {
        if (scenario === "side-active") {
          return {
            data: [{ id: "side-visual-1", preview: "Why does the collapsed title bar need an 88pt left inset?" }],
          } as T;
        }
        return { data: [] } as T;
      }
      if (req?.operation === "context") {
        return {
          snapshotId: "snap-visual-1",
          data:
            scenario === "side-active"
              ? [{ sourceTurnId: "turn-1", sourceItemId: "a1", text: "Unified 46pt title bar with native macOS traffic light inset." }]
              : [],
          nextCursor: null,
        } as T;
      }
      return {} as T;
    },
    watchThread: async (projectId, threadId) => ({
      identity: {
        connectionId: "conn-prod-1",
        gatewayGeneration: "gen-prod-1",
        subscriptionId: `watch-${threadId}`,
        projectId,
        serviceGeneration: "svc-1",
        threadId,
        sequence: 1,
      },
      writable: false,
      access: { kind: "live" },
      snapshot: {
        thread: {
          id: threadId,
          conversation: {
            kind: "side",
            policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
          },
          turns: scenario === "side-active" ? sideTurns : [],
        },
      },
    }),
    unwatchThread: async () => {},
    onWatchedSessionEvent: () => () => {},
    request: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === "desktop.command" && params?.command === "workspace") {
        if ((params.request as { operation?: string })?.operation === "status") return { available: false, entries: [] } as T;
        if (scenario === "changes-diff") {
          return {
            token: "rev-diff-1",
            files: SAMPLE_REVIEW_FILES,
          } as T;
        }
        return { token: "rev-empty-1", files: [] } as T;
      }
      return {} as T;
    },
    onSessionEvent: () => () => {},
    browser: (() => {
      // 视觉矩阵离线夹具：提供确定性 Host Chromium Viewport（零原生 <WebView>），验证地址归一化与预览态。
      const map = new Map<string, Viewport>();
      // 最小有效 1x1 白色 PNG（供离屏视觉矩阵展示已加载页面画面）。
      const pixelPng = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (c) => c.charCodeAt(0),
      );
      return (projectId: string, threadId: string) => {
        const key = `${projectId}:${threadId}`;
        let vp = map.get(key);
        if (!vp) {
          const target = { projectId, threadId, serviceGeneration: "svc-1" };
          const page = {
            target,
            sessionId: "sess-visual",
            providerGeneration: "prov-visual",
            pageId: "page-visual",
          };
          let currentUrl = "about:blank";
          let revision = 0;
          let seq = 0;
          const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };
          const rpc: Request = async <T,>(
            method: string,
            params: Record<string, unknown>,
            commandId?: string,
          ) => {
            if (method === "browser.runtime.status") {
              return {
                phase: "ready",
                version: "136.0.0",
                digest: "visual0123456789",
                expandedBytes: 0,
                bytes: 0,
                received: 0,
                restartRequired: false,
                canManage: false,
                schedulePreflight: false,
                installedVersions: [],
              } as T;
            }
            if (method === "browser.session.open") {
              currentUrl = typeof params.initialUrl === "string" ? params.initialUrl : "about:blank";
              revision += 1;
              return {
                commandId,
                state: { fence, revision, owner: "human", phase: "ready", cleanupConfirmed: false },
                submissionUnknown: false,
                admissionState: "accepted",
              } as T;
            }
            if (method === "browser.session.subscribe") {
              const subId = "sub-visual";
              const st = {
                fence,
                revision: Math.max(1, revision),
                owner: "human" as const,
                phase: "ready" as const,
                cleanupConfirmed: false,
              };
              setTimeout(() => {
                vp?.event({
                  event: "browser.updated",
                  subscriptionId: subId,
                  sequence: 1,
                  state: st,
                  cause: "navigation",
                  navigation: {
                    url: currentUrl,
                    title: "AReaL Local Fixture",
                    canGoBack: false,
                    canGoForward: false,
                    inspecting: false,
                  },
                });
                vp?.frame(pixelPng);
              }, 0);
              return {
                subscriptionId: subId,
                sequence: 0,
                state: st,
                pages: [page],
                stream: {
                  streamId: "stream-visual",
                  codec: params.codec ?? "hybrid",
                  maxBytes: params.codec === "hybrid" ? 8388608 : 524288,
                  maxFps: params.maxFps ?? 60,
                },
              } as T;
            }
            if (method === "browser.page.command" && params.op === "navigate") {
              currentUrl = typeof params.url === "string" ? params.url : currentUrl;
              revision += 1;
            }
            return {
              commandId,
              method,
              op: params.op,
              state: { fence, revision: Math.max(1, revision), owner: "human", phase: "ready", cleanupConfirmed: false },
              submissionUnknown: false,
              admissionState: "accepted",
            } as T;
          };
          vp = new Viewport(
            target,
            rpc,
            async () =>
              JSON.stringify({
                v: 1,
                codec: "png",
                streamId: "stream-visual",
                subscriptionId: "sub-visual",
                seq: ++seq,
                ptsMs: Date.now(),
                width: 1,
                height: 1,
                payloadBytes: pixelPng.length,
                viewport: { width: 800, height: 600, scale: 2 },
                fence,
              }),
            undefined,
            true,
            true,
          );
          map.set(key, vp);
        }
        return vp;
      };
    })(),
    close: () => {},
  };
}

function terminalPreviewFor(
  scenario: ProdScenario,
): Parameters<typeof TerminalPane>[0]["initialPreview"] {
  if (scenario === "terminal-running" || scenario === "chinese") {
    return {
      state: "Running",
      output:
        "$ git status -sb\r\n## feat/nsh-v1-replacement\r\n M clients/nsh/app-shell/AppShell.tsx\r\n M clients/nsh/features/side/SidePane.tsx\r\n$ bash clients/nsh/verification/verify.sh logic\r\n✓ 132 tests: 132 passed, 0 failed\r\n",
    };
  }
  if (scenario === "side-diagnostic") {
    return {
      state: "Ready",
      rejection: "Terminal was not started · connect/SOCKET_UNAVAILABLE",
    };
  }
  return undefined;
}

export function mountProductionMatrix(scenario: ProdScenario) {
  const adapter = createProductionAdapter(scenario);
  const store = createThreadPersistenceStore(`prod-visual-${scenario}`, createMemoryStorage());
  mount(() => (
    <Window
      id="main"
      title="AReaL Harness"
      titleBar={{ style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1440, height: 900 }}
      minSize={{ width: 840, height: 620 }}
    >
      <AppShell
        adapter={adapter}
        demo={false}
        store={store}
        terminalPreview={terminalPreviewFor(scenario)}
      />
    </Window>
  ));
}
