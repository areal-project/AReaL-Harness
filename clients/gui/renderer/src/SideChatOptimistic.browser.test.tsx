import "@areal/harness-ui/surfaces.css";
import "@areal/harness-ui/side-chat.css";
import "./workspace.layout.css";
import type {} from "@vitest/browser-playwright";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { Composer } from "./Composer.js";
import { ExecutableSideChatPane } from "./ExecutableSideChatPane.js";
import { SidePane } from "./app-shell/SidePane.js";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import { useSideConversations } from "./state/useSideConversations.js";
import { useWorkspacePanels } from "./state/useWorkspacePanels.js";
import { isSideChatTab } from "./useSideChatTabs.js";
import type { Action, Data, PlatformServices, Snapshot } from "./services.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type HarnessController = {
  setParentThread: (threadId: string) => void;
  deliverWatchedThread: (threadId: string, thread: Data | undefined) => void;
  getPanel: () => string;
  getWatchCalls: () => Array<{ projectId: string; threadId: string; parentThreadId?: string }>;
};

async function mountSideWorkbench({
  onSideCreate,
  onSideRecover,
  onWatchRead,
  dark = false,
}: {
  onSideCreate: (params: Data) => Promise<Data>;
  onSideRecover?: (params: Data) => Promise<Data>;
  onWatchRead?: (target: {
    projectId: string;
    threadId: string;
    parentThreadId?: string;
  }) => Promise<void>;
  dark?: boolean;
}) {
  await page.viewport(1280, 720);
  const host = document.createElement("div");
  host.style.display = "flex";
  host.style.width = "1280px";
  host.style.height = "720px";
  host.style.background = "var(--color-background)";
  host.style.color = "var(--color-foreground)";
  host.style.overflow = "hidden";
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.classList.add(dark ? "dark" : "light");
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.body.style.margin = "0";
  document.body.append(host);
  const root = createRoot(host);

  const projectId = `proj-${crypto.randomUUID()}`;
  const watchCalls: Array<{ projectId: string; threadId: string; parentThreadId?: string }> = [];
  let controller!: HarnessController;

  const resourceAction = vi.fn(async (name: string, params: Data) => {
    if (name === "side" && params.operation === "create") return onSideCreate(params);
    if (name === "side" && params.operation === "recover")
      return onSideRecover ? onSideRecover(params) : { confirmed: false };
    if (name === "side" && params.operation === "close") return { cleanupConfirmed: true };
    if (name === "workspace" && params.operation === "files") return { data: [] };
    return {};
  }) as unknown as Action;

  const services: PlatformServices = {
    snapshot: vi.fn(async () => ({ projects: [] }) as unknown as Snapshot),
    onSnapshot: () => () => {},
    action: resourceAction,
    preview: vi.fn(async () => ({ destination: "external" })),
    reads: {
      watch: vi.fn((target) => {
        watchCalls.push(target);
        return () => {};
      }),
      readWatched: vi.fn(async (target) => {
        if (onWatchRead) await onWatchRead(target);
      }),
    },
  } as unknown as PlatformServices;

  function WorkbenchHarness() {
    const [activeParentId, setActiveParentId] = useState("parent-1");
    const [watchedThreads, setWatchedThreads] = useState<Record<string, Data>>({});
    const workspacePanels = useWorkspacePanels();
    const { panel, panelTabs, workspaceView } = workspacePanels.view;
    const panelRef = useRef(panel);
    panelRef.current = panel;

    const parentThreads: Record<string, Data> = {
      "parent-1": {
        id: "parent-1",
        title: "Main Thread 1",
        turns: [
          {
            id: "pt-1",
            status: "completed",
            items: [
              { id: "pu-1", type: "userMessage", content: [{ type: "text", text: "Hello main" }] },
            ],
          },
        ],
      },
      "parent-2": {
        id: "parent-2",
        title: "Main Thread 2",
        turns: [],
      },
    };
    const project: Data = {
      id: projectId,
      root: "/workspace/demo",
      pending: [],
      outcomes: {},
      configurations: {
        "parent-1": {
          model: { providerId: "test", modelId: "model-1" },
          revision: 1,
          options: { permissionPreset: "autoReview" },
        },
        "parent-2": {
          model: { providerId: "test", modelId: "model-1" },
          revision: 1,
          options: { permissionPreset: "autoReview" },
        },
      },
      models: [{ providerId: "test", modelId: "model-1", available: true }],
      core: {
        instanceId: "gen-1",
        serviceGeneration: "gen-1",
        features: { sideExecutableV2: true, ordinaryTurnSubmit: true },
      },
      state: {
        connected: true,
        threads: parentThreads,
        watchedThreads,
        queues: {},
        interactions: {},
      },
    };
    const snapshot: Snapshot = {
      projects: [project],
      connection: { state: "ready" },
      sideConnectionId: "side-conn-1",
    } as unknown as Snapshot;

    const currentThread = parentThreads[activeParentId];
    const panelOwner = `${project.id}:${activeParentId}`;
    useEffect(() => {
      workspacePanels.commitOwner(panelOwner, []);
    }, [panelOwner, panel, panelTabs]);

    const side = useSideConversations(
      project,
      currentThread,
      activeParentId,
      snapshot,
      resourceAction,
      workspacePanels,
      false,
      false,
      () => {},
      () => {},
    );

    controller = {
      setParentThread: (nextId) => flushSync(() => setActiveParentId(nextId)),
      deliverWatchedThread: (threadId, thread) =>
        flushSync(() =>
          setWatchedThreads((current) => {
            const next = { ...current };
            if (thread) next[threadId] = thread;
            else delete next[threadId];
            return next;
          }),
        ),
      getPanel: () => panelRef.current,
      getWatchCalls: () => [...watchCalls],
    };

    const retainedPanels = side.sideChats.tabs.map((tab) => {
      const selected =
        tab.projectId === project.id && tab.parentId === activeParentId && panel === tab.id;
      return {
        id: tab.id,
        visible: selected,
        content: (
          <ExecutableSideChatPane
            tab={tab}
            project={project}
            projects={[project]}
            services={services}
            dark={dark}
            active={selected && workspaceView !== "conversation"}
            resource=""
            executionBlocked={false}
            onNew={side.newSide}
            onOpenResource={(name) => side.openSideResource(tab, name)}
            onRemoveResource={(name) => side.removeSideResource(tab, name)}
            onBackToChat={() => workspacePanels.selectPanel(tab.id)}
            onBinding={() => {}}
            onInspectClose={() => {}}
            onRetryCreation={() => side.retrySideCreation(tab)}
            onInspectCreation={() => side.inspectSideCreation(tab)}
            onDismissCreation={() => side.dismissSideCreation(tab)}
            onRestoreCreationToInput={() => side.restoreSideCreationToInput(tab)}
            onCreationSettled={() => side.settleSideCreation(tab)}
          />
        ),
      };
    });

    return (
      <div
        className="work-area"
        data-workspace-view="split"
        style={{ display: "flex", flex: 1, minHeight: 0, width: "100%", overflow: "hidden" }}
      >
        <div
          className="work-surface"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            minWidth: 0,
            padding: 16,
          }}
        >
          <Composer
            key={activeParentId}
            project={project}
            thread={currentThread}
            action={resourceAction}
            readAction={resourceAction}
            onPanel={() => {}}
            onNew={() => {}}
            onSide={async (text) => {
              await side.createSide(text);
            }}
            executionBlocked={false}
          />
        </div>
        <SidePane
          workspaceKey={project.root}
          ownerTaskId={activeParentId}
          active={panel}
          names={panelTabs}
          onNewSide={side.newSide}
          retainedPanels={retainedPanels}
          dirtyFiles={{}}
          canClose={async (names) => {
            for (const name of names.filter(isSideChatTab)) {
              const tab = side.sideChats.tabs.find((item) => item.id === name);
              if (tab) {
                await side.sideChats.close(tab);
                side.removeSideTab(tab);
              }
            }
            return true;
          }}
          onSelect={(name) => workspacePanels.selectPanel(name)}
          onChange={(tabs) =>
            workspacePanels.replaceTabs(tabs, (childId) =>
              side.sideChats.hasChild(project.id, childId),
            )
          }
          onHide={workspacePanels.hidePanel}
          titleFor={(name) =>
            isSideChatTab(name)
              ? `侧边聊天 ${side.sideChats.tabs.find((item) => item.id === name)?.ordinal ?? ""}`
              : name
          }
          render={() => null}
        />
      </div>
    );
  }

  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <WorkbenchHarness />
      </ApplicationIntlProvider>,
    ),
  );

  onTestFinished(() => {
    root.unmount();
    host.remove();
    document.documentElement.classList.remove("light", "dark");
    delete document.documentElement.dataset.theme;
  });

  return {
    host,
    resourceAction,
    getController: () => controller,
  };
}

function visibleSidePane(host: HTMLElement) {
  return host.querySelector<HTMLElement>(
    '.side-pane-retained-content:not(.hidden) [data-testid="side-chat-pane"]',
  );
}

test("opens optimistic side pane on Frame 1, keeps main composer live, and transitions with 0 blank frames and 0 duplicate bubbles", async () => {
  const createGate = deferred<Data>();
  const watchGate = deferred<void>();
  const { host, getController } = await mountSideWorkbench({
    onSideCreate: () => createGate.promise,
    onWatchRead: () => watchGate.promise,
  });

  const input = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
  await userEvent.click(input);
  await userEvent.keyboard("/side Explain this race{Enter}");

  // Frame 1: BEFORE side.create resolves, Side pane is already visible with the user's message bubble.
  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane).not.toBeNull();
    expect(pane?.getAttribute("data-side-creation-status")).toBe("creating");
    expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Explain this race");
    expect(pane?.querySelector('[data-testid="pending-message"]')).not.toBeNull();
  });

  // Main composer is cleared immediately and accepts a brand-new draft while side.create is in flight.
  await userEvent.click(input);
  await userEvent.keyboard("Main composer stays live");
  expect(input.textContent).toContain("Main composer stays live");
  expect(getController().getWatchCalls()).toHaveLength(0);

  // Phase 2: side.create resolves -> session.watch is STILL pending -> 0 blank frames!
  createGate.resolve({ threadId: "side-live-1", turnId: "side-turn-1" });
  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-thread-id")).toBe("side-live-1");
    expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Explain this race");
    expect(getController().getWatchCalls()).toHaveLength(1);
  });

  // Phase 3a: watchedThreads arrives briefly with turns: [] -> STILL no blank or EmptyState flash!
  getController().deliverWatchedThread("side-live-1", {
    id: "side-live-1",
    conversation: {
      kind: "side",
      policy: { kind: "sideExecutableV2" },
      origin: { sourceThreadId: "parent-1" },
    },
    turns: [],
  });
  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Explain this race");
  });

  // Phase 3b: Turn 1 projects into watchedThreads -> seamless handoff with 0 duplicate bubbles!
  watchGate.resolve();
  getController().deliverWatchedThread("side-live-1", {
    id: "side-live-1",
    conversation: {
      kind: "side",
      policy: { kind: "sideExecutableV2" },
      origin: { sourceThreadId: "parent-1" },
    },
    turns: [
      {
        id: "side-turn-1",
        status: "completed",
        items: [
          {
            id: "side-u1",
            type: "userMessage",
            content: [{ type: "text", text: "Explain this race" }],
          },
          {
            id: "side-a1",
            type: "agentMessage",
            text: "Here is the live side answer.",
          },
        ],
      },
    ],
  });

  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.querySelector('[data-testid="pending-message"]')).toBeNull();
    expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Explain this race");
    expect(pane?.textContent).toContain("Here is the live side answer.");
  });
  // Main composer draft was never corrupted or overwritten across the entire handoff.
  expect(input.textContent).toContain("Main composer stays live");
});

test("closing pending tab or switching parent thread mid-side.create does not reopen or leak watch", async () => {
  const createGate1 = deferred<Data>();
  const createGate2 = deferred<Data>();
  let calls = 0;
  const { host, getController } = await mountSideWorkbench({
    onSideCreate: () => {
      calls++;
      return calls === 1 ? createGate1.promise : createGate2.promise;
    },
  });

  const input = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
  await userEvent.click(input);
  await userEvent.keyboard("/side Close me mid-flight{Enter}");

  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="side-chat-pane"]')).not.toBeNull();
  });

  // Close the pending Side tab BEFORE side.create resolves.
  const closeTabButton = host.querySelector<HTMLButtonElement>('button[aria-label*="关闭"]');
  expect(closeTabButton).not.toBeNull();
  await userEvent.click(closeTabButton!);
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="side-chat-pane"]')).toBeNull();
  });

  createGate1.resolve({ threadId: "side-closed-stale" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(host.querySelector('[data-testid="side-chat-pane"]')).toBeNull();
  expect(getController().getWatchCalls()).toHaveLength(0);

  // Now submit /side on parent-1 and switch to parent-2 mid-flight.
  await userEvent.click(input);
  await userEvent.keyboard("/side Switch parent mid-flight{Enter}");
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="side-chat-pane"]')).not.toBeNull();
  });

  getController().setParentThread("parent-2");
  await vi.waitFor(() => {
    expect(getController().getPanel()).toBe("");
  });

  createGate2.resolve({ threadId: "side-parent1-live" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  // Parent-2 stays clean and does NOT leak a session.watch call while inactive!
  expect(getController().getPanel()).toBe("");
  expect(getController().getWatchCalls()).toHaveLength(0);

  // Returning to parent-1 shows the promoted live side tab seamlessly!
  getController().setParentThread("parent-1");
  await vi.waitFor(() => {
    expect(getController().getPanel()).toBe("side:side-parent1-live");
    expect(getController().getWatchCalls()).toHaveLength(1);
    expect(getController().getWatchCalls()[0]?.threadId).toBe("side-parent1-live");
  });
});

test("shows honest error recovery with Retry on regular failure and forbids blind retry on submissionUnknown", async () => {
  let attempt = 0;
  const originalRequestId = "ac15ee9c-0a56-42a7-8db4-d2a316fc872b";
  const recoverCalls: Data[] = [];
  const { host, getController } = await mountSideWorkbench({
    onSideCreate: async (params) => {
      attempt++;
      if (attempt === 1) {
        throw Object.assign(new Error("RESOURCE_UNAVAILABLE"), { code: "RESOURCE_UNAVAILABLE" });
      }
      if (attempt === 2) {
        return { threadId: "side-after-retry" };
      }
      throw Object.assign(new Error("Response lost"), {
        submissionUnknown: true,
        requestId: originalRequestId,
        outcome: {
          kind: "unconfirmed",
          operation: {
            requestId: originalRequestId,
            method: "areal/side/create",
            target: { kind: "project" },
          },
        },
        params,
      });
    },
    onSideRecover: async (params) => {
      recoverCalls.push(params);
      return { confirmed: true, requestId: originalRequestId, threadId: "side-recovered-1" };
    },
  });

  const input = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
  await userEvent.click(input);
  await userEvent.keyboard("/side Recoverable prompt{Enter}");

  // Regular error preserves text and exposes Retry button.
  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-side-creation-status")).toBe("failed");
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Recoverable prompt");
    expect(pane?.querySelector('[data-testid="side-retry-creation"]')).not.toBeNull();
  });

  await userEvent.click(
    visibleSidePane(host)!.querySelector<HTMLButtonElement>('[data-testid="side-retry-creation"]')!,
  );
  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-thread-id")).toBe("side-after-retry");
  });

  // Now trigger submissionUnknown -> NO Retry button, only Inspect original request!
  await userEvent.click(input);
  await userEvent.keyboard("/side Unknown outcome prompt{Enter}");

  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-side-creation-status")).toBe("awaitingRecovery");
    expect(pane?.querySelector(".user-bubble")?.textContent).toContain("Unknown outcome prompt");
    expect(pane?.querySelector('[data-testid="side-retry-creation"]')).toBeNull();
    expect(pane?.querySelector('[data-testid="side-inspect-creation"]')).not.toBeNull();
  });

  // Never auto-retried!
  expect(attempt).toBe(3);

  await userEvent.click(
    visibleSidePane(host)!.querySelector<HTMLButtonElement>(
      '[data-testid="side-inspect-creation"]',
    )!,
  );
  await vi.waitFor(() => {
    expect(recoverCalls).toHaveLength(1);
    expect(recoverCalls[0]).toMatchObject({
      operation: "recover",
      method: "areal/side/create",
      requestId: originalRequestId,
    });
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-thread-id")).toBe("side-recovered-1");
  });
  expect(
    getController()
      .getWatchCalls()
      .some((call) => call.threadId === "side-recovered-1"),
  ).toBe(true);
});

test("restore-to-input only fills an empty main composer and never overwrites a live draft", async () => {
  const { host } = await mountSideWorkbench({
    onSideCreate: async () => {
      throw Object.assign(new Error("RESOURCE_UNAVAILABLE"), { code: "RESOURCE_UNAVAILABLE" });
    },
  });

  const input = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
  await userEvent.click(input);
  await userEvent.keyboard("/side Keep my prompt safe{Enter}");

  await vi.waitFor(() => {
    const pane = visibleSidePane(host);
    expect(pane?.getAttribute("data-side-creation-status")).toBe("failed");
    expect(pane?.querySelector('[data-testid="side-restore-creation"]')).not.toBeNull();
  });

  // Start typing a new draft in the main composer; clicking Restore must NOT overwrite it.
  await userEvent.click(input);
  await userEvent.keyboard("New main draft");
  await userEvent.click(
    visibleSidePane(host)!.querySelector<HTMLButtonElement>(
      '[data-testid="side-restore-creation"]',
    )!,
  );
  expect(input.textContent).toContain("New main draft");
  expect(visibleSidePane(host)).not.toBeNull();

  // Clear the main composer, then Restore safely brings back `/side Keep my prompt safe` and closes the failed tab.
  await userEvent.click(input);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => {
    expect(input.textContent?.trim() ?? "").toBe("");
  });
  await userEvent.click(
    visibleSidePane(host)!.querySelector<HTMLButtonElement>(
      '[data-testid="side-restore-creation"]',
    )!,
  );
  await vi.waitFor(() => {
    expect(input.textContent).toContain("/side Keep my prompt safe");
    expect(visibleSidePane(host)).toBeNull();
  });
});

test.each([
  ["light", false],
  ["dark", true],
] as const)(
  "renders optimistic pending, settled live, and error recovery states cleanly in %s theme",
  async (themeName, dark) => {
    const createGate = deferred<Data>();
    const { host, getController } = await mountSideWorkbench({
      dark,
      onSideCreate: async (params) => {
        if (params.firstInput?.text === "Trigger failure preview") {
          throw Object.assign(new Error("RESOURCE_UNAVAILABLE"), { code: "RESOURCE_UNAVAILABLE" });
        }
        return createGate.promise;
      },
    });

    const input = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    await userEvent.click(input);
    await userEvent.keyboard("/side Check optimistic side pane layout and contrast{Enter}");

    await vi.waitFor(() => {
      const pane = visibleSidePane(host);
      expect(pane?.getAttribute("data-side-creation-status")).toBe("creating");
      expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    });
    if (import.meta.env.VITE_ITEM320_CAPTURE) {
      await page.screenshot({
        path: `../../test-results/item320-screenshots/${themeName}-optimistic-pending.png`,
      });
    }

    createGate.resolve({ threadId: `side-visual-${themeName}`, turnId: "t-visual-1" });
    await vi.waitFor(() => {
      expect(visibleSidePane(host)?.getAttribute("data-thread-id")).toBe(
        `side-visual-${themeName}`,
      );
    });
    getController().deliverWatchedThread(`side-visual-${themeName}`, {
      id: `side-visual-${themeName}`,
      conversation: {
        kind: "side",
        policy: { kind: "sideExecutableV2" },
        origin: { sourceThreadId: "parent-1" },
      },
      turns: [
        {
          id: "t-visual-1",
          status: "completed",
          items: [
            {
              id: "u-visual-1",
              type: "userMessage",
              content: [{ type: "text", text: "Check optimistic side pane layout and contrast" }],
            },
            {
              id: "a-visual-1",
              type: "agentMessage",
              text: "The side pane opened on Frame 1, bridged session.watch with zero blank frames, and handed off to the live transcript without duplicate user bubbles.",
            },
          ],
        },
      ],
    });
    await vi.waitFor(() => {
      const pane = visibleSidePane(host);
      expect(pane?.querySelector('[data-testid="pending-message"]')).toBeNull();
      expect(pane?.querySelectorAll(".user-bubble").length).toBe(1);
    });
    if (import.meta.env.VITE_ITEM320_CAPTURE) {
      await page.screenshot({
        path: `../../test-results/item320-screenshots/${themeName}-settled-live.png`,
      });
    }

    await userEvent.click(input);
    await userEvent.keyboard("/side Trigger failure preview{Enter}");
    await vi.waitFor(() => {
      expect(visibleSidePane(host)?.getAttribute("data-side-creation-status")).toBe("failed");
    });
    if (import.meta.env.VITE_ITEM320_CAPTURE) {
      await page.screenshot({
        path: `../../test-results/item320-screenshots/${themeName}-error-recovery.png`,
      });
    }
  },
);
