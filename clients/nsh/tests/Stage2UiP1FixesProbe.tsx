import { Text, View, host, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { ChatFeature } from "../features/chat/ChatFeature";
import { SidePane } from "../features/side/SidePane";
import { SIDE_START } from "../../client-ts/src/side-chat-session/requests.ts";
import { createSideChatStore } from "../features/side/sideController";
import type { ShellHostAdapter, WorkbenchReadMethod } from "../features/chat/types";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import { COMPOSER_PROJECT, createDraftWorktreeFixture } from "./visual/composerFixtures";
import type { SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";

const scene = String(host.params?.scene ?? "workbench-swarm");
const LONG_BRANCH_NAME = "fix/nsh-stage2-dogfood-ui-p1s-and-branch-search";

function buildMultiProjectAdapter(extraBranches: string[] = []): ShellHostAdapter {
  const adapter = createProductionAdapter("chat");
  const { host: draftHost } = createDraftWorktreeFixture({});
  adapter.command = async <T,>() => ({ admissionState: "accepted" }) as T;
  adapter.composerModels = draftHost.composerModels;
  const baseAuthority = adapter.authority?.();
  const draftAuthority = draftHost.authority?.();
  adapter.authority = () => {
    if (!baseAuthority) return draftAuthority;
    if (!draftAuthority) return baseAuthority;
    return {
      ...baseAuthority,
      capabilities: {
        ...baseAuthority.capabilities,
        readMethods: Array.from(
          new Set([
            ...(baseAuthority.capabilities.readMethods ?? []),
            ...(draftAuthority.capabilities.readMethods ?? []),
          ]),
        ),
        writeMethods: Array.from(
          new Set([
            ...(baseAuthority.capabilities.writeMethods ?? []),
            ...(draftAuthority.capabilities.writeMethods ?? []),
          ]),
        ),
      },
    };
  };
  adapter.workbenchRead = async <T,>(
    method: WorkbenchReadMethod,
    params?: Record<string, unknown>,
  ) => {
    const res = await draftHost.workbenchRead!<T>(method, params);
    if (
      method === "worktree.read" &&
      params?.operation === "worktreeOptions" &&
      extraBranches.length > 0 &&
      res &&
      typeof res === "object" &&
      "branches" in res
    ) {
      const current = (res as { branches: string[] }).branches;
      return {
        ...(res as Record<string, unknown>),
        branches: [...current, ...extraBranches],
      } as T;
    }
    return res;
  };
  const baseSubscribe = adapter.subscribeShell.bind(adapter);
  adapter.subscribeShell = async (listener) => {
    return baseSubscribe((frame) => {
      const baseProjects = (frame.snapshot?.projects ?? []) as Array<Record<string, unknown>>;
      const secondProject = {
        projectId: "proj-harness-demo",
        name: "harness-demo",
        workspace: "/tmp/harness-demo",
        state: "ready",
        serviceGeneration: "svc-demo-1",
        alias: { sourceId: "local", projectId: "proj-harness-demo" },
        summaries: {
          state: "ready",
          items: [
            {
              id: "thread-demo-1",
              name: "确认数字输入的含义",
              preview: "确认数字输入的含义",
              updatedAt: 1730000100,
              createdAt: 1730000000,
            },
            {
              id: "thread-demo-2",
              name: "3",
              preview: "3",
              updatedAt: 1730000050,
              createdAt: 1730000000,
            },
          ],
        },
      };
      listener({
        ...frame,
        snapshot: {
          ...frame.snapshot,
          projects: [...baseProjects, secondProject],
        },
      });
    });
  };
  return adapter;
}

if (scene === "workbench-swarm") {
  const adapter = createProductionAdapter("changes-diff");
  const swarmSnapshot: SwarmSnapshot = {
    swarmId: "p1-swarm",
    logicalProjectId: "proj-areal",
    parentThreadId: "thread-chrome",
    title: "Tab bar swarm",
    brief: "Verify 5 tabs fit without clipping.",
    plan: "Inspect bounds.",
    status: "open",
    metaRevision: 1,
    eventSeq: 0,
    boardSeq: 0,
    swarmGeneration: 1,
    truncated: false,
    members: [],
    openAsks: [],
  };
  const swarmTransport: SwarmTransport = {
    generation: "gen-p1-1",
    allows: () => true,
    listen: () => () => {},
    call: async (method) => {
      if ((method as string) === "swarm.get") return swarmSnapshot as never;
      return { items: [], hasMore: false } as never;
    },
  };
  adapter.swarm = () => swarmTransport;
  mount(() => (
    <Window id="main" title="P1 Workbench Tabs" defaultSize={{ width: 1440, height: 900 }}>
      <AppShell adapter={adapter} demo={false} />
    </Window>
  ));
} else if (scene === "narrow-side-recovery") {
  const base = createProductionAdapter("chat");
  const memory = new Map<string, string>();
  const store = createSideChatStore("p1-narrow-recovery", {
    getItem: async (k) => memory.get(k) ?? null,
    setItem: async (k, v) => {
      memory.set(k, v);
    },
    removeItem: async (k) => {
      memory.delete(k);
    },
  });
  store.requests("proj-areal", "thread-chrome").set(
    SIDE_START,
    {
      requestId: "req-narrow-recovery-1",
      method: "areal/side/start",
      sourceThreadId: "thread-chrome",
      key: SIDE_START,
      draftTargetKey: "__new__",
      draftRevision: 1,
      createdAt: Date.now() - 5000,
    },
  );
  const adapter: ShellHostAdapter = {
    ...base,
    request: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === "desktop.command" && params?.command === "side.list") {
        return { items: [] } as T;
      }
      return base.request!<T>(method, params);
    },
  };
  mount(() => (
    <Window id="main" title="P1 Narrow Side Recovery" defaultSize={{ width: 260, height: 760 }}>
      <SidePane
        host={adapter}
        target={{ projectId: "proj-areal", threadId: "thread-chrome" }}
        store={store}
        close={() => {}}
      />
    </Window>
  ));
} else if (scene === "fork-inherited-markdown" || scene === "fork-inherited-fallback") {
  const openedLink = signal("");
  const isFallback = scene === "fork-inherited-fallback";
  const sourceThreadId = isFallback ? "019b8a12-3456-7890-abcd-ef0123456789" : "parent-orbit";
  const firstPrompt = isFallback ? "Review the Orbit workspace" : "Hi";
  const { host: forkHost } = createDraftWorktreeFixture({});
  const baseOpenThread = forkHost.openThread.bind(forkHost);
  forkHost.workbenchRead = async <T,>(
    method: WorkbenchReadMethod,
    params?: Record<string, unknown>,
  ) => {
    if (method === "desktop.command") return { configuration: { revision: 1 } } as T;
    return createDraftWorktreeFixture({}).host.workbenchRead!<T>(method, params);
  };
  forkHost.openThread = async (...args) => {
    const opened = await baseOpenThread(...args);
    Object.assign(opened.snapshot.thread as Record<string, unknown>, {
      conversation: { kind: "fork", historySeed: { snapshotId: "seed-p1" } },
    });
    forkHost.request = async <T,>(method: string, params?: Record<string, unknown>) => {
      if (method !== "session.history" || params?.view !== "inherited") {
        throw new Error(`Unexpected read ${method}`);
      }
      return {
        ...opened.identity,
        view: "conversation",
        page: {
          snapshotId: "seed-p1",
          complete: true,
          nextCursor: null,
          data: [
            {
              sourceThreadId,
              sourceTurnId: "turn-origin-1",
              sourceItemId: "u1",
              sourceTurnStatus: "completed",
              turn: { status: "completed" },
              item: {
                id: "u1",
                type: "userMessage",
                text: firstPrompt,
                content: [{ type: "text", text: firstPrompt }],
              },
            },
            {
              sourceThreadId,
              sourceTurnId: "turn-origin-1",
              sourceItemId: "a1",
              sourceTurnStatus: "completed",
              turn: { status: "completed" },
              item: {
                id: "a1",
                type: "agentMessage",
                text: [
                  "### Workspace overview",
                  "",
                  "The release checklist lives in [README.md](README.md). The sample in [orbit.ts](src/orbit.ts) computes the next waypoint.",
                  "",
                  "- Review the updated orbit radius.",
                  "- Check the preview before publishing.",
                ].join("\n"),
              },
            },
          ],
        },
      } as T;
    };
    return opened;
  };
  mount(() => (
    <Window id="main" title="P1 Fork Inherited Markdown" defaultSize={{ width: 960, height: 720 }}>
      <View class="flex-1 bg-background">
        <Text testID="probe.link" class="h-0 overflow-hidden">
          {() => openedLink()}
        </Text>
        <ChatFeature
          adapter={forkHost}
          host={forkHost}
          projectId={COMPOSER_PROJECT.projectId}
          projectAlias={COMPOSER_PROJECT.alias}
          threadId="thread-fork-child"
          workspaceRoot="/workspace/Orbit"
          projectThreads={
            isFallback
              ? [{ threadId: "other-thread", title: "Unrelated thread" }]
              : [{ threadId: "parent-orbit", title: "Orbit parent" }]
          }
          onOpenFile={(filePath) => openedLink.set(filePath)}
          capabilities={{
            canSend: true,
            canInterrupt: true,
            canApprove: true,
            canLoadHistory: true,
            canCheckReceipt: true,
          }}
        />
      </View>
    </Window>
  ));
} else if (scene === "sidebar-selection") {
  const adapter = buildMultiProjectAdapter();
  mount(() => (
    <Window id="main" title="P1 Sidebar Selection" defaultSize={{ width: 1440, height: 900 }}>
      <AppShell adapter={adapter} demo={false} />
    </Window>
  ));
} else if (scene === "worktree-welcome") {
  const adapter = buildMultiProjectAdapter([LONG_BRANCH_NAME]);
  mount(() => (
    <Window id="main" title="P1 Worktree Welcome" defaultSize={{ width: 1440, height: 900 }}>
      <AppShell adapter={adapter} demo={false} />
    </Window>
  ));
}
