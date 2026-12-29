import { Text, View, host, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { InheritedTurnsHeader } from "../features/chat/ForkActionAndInheritedHeader";
import type { ChatTurn } from "../features/chat/advancedProjection";
import { SidePane } from "../features/side/SidePane";
import {
  SIDE_LEDGER_NEW_START,
  createSideChatStore,
} from "../features/side/sideController";
import type { ShellHostAdapter } from "../features/chat/types";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import { COMPOSER_PROJECT, createDraftWorktreeFixture } from "./visual/composerFixtures";
import type { SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";

const scene = String(host.params?.scene ?? "workbench-swarm");

function buildMultiProjectAdapter(): ShellHostAdapter {
  const adapter = createProductionAdapter("chat");
  const { host: draftHost } = createDraftWorktreeFixture({});
  adapter.command = async <T,>() => ({ admissionState: "accepted" }) as T;
  adapter.composerModels = draftHost.composerModels;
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
  void store.savePending(
    "proj-areal",
    "thread-chrome",
    {
      requestId: "req-narrow-recovery-1",
      method: "areal/side/start",
      sourceThreadId: "thread-chrome",
      ledgerKey: SIDE_LEDGER_NEW_START,
      draftTargetKey: "__new__",
      draftRevision: 1,
      createdAt: Date.now() - 5000,
    },
    SIDE_LEDGER_NEW_START,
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
} else if (scene === "fork-inherited-markdown") {
  const openedLink = signal("");
  const inheritedTurns: ChatTurn[] = [
    {
      id: "turn-origin-1",
      status: "completed",
      inheritedFrom: "019b8a12-3456-7890-abcd-ef0123456789",
      items: [
        {
          id: "u1",
          type: "userMessage",
          text: "Review the Orbit workspace",
          content: [{ type: "text", text: "Review the Orbit workspace" }],
        },
        {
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
      ],
    },
  ];
  mount(() => (
    <Window id="main" title="P1 Fork Inherited Markdown" defaultSize={{ width: 960, height: 720 }}>
      <View class="flex-1 bg-background p-6">
        <Text testID="probe.link" class="h-0 overflow-hidden">
          {() => openedLink()}
        </Text>
        <InheritedTurnsHeader
          turns={() => inheritedTurns}
          defaultExpanded
          onLinkPress={(url) => openedLink.set(url)}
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
  const { host: wtHost } = createDraftWorktreeFixture({});
  mount(() => (
    <Window id="main" title="P1 Worktree Welcome" defaultSize={{ width: 1440, height: 900 }}>
      <DraftComposerView
        host={wtHost}
        project={COMPOSER_PROJECT}
        projectName="Orbit"
        sourceRoot="/workspace/Orbit"
        initialWorktreeOpen={false}
        onCreated={() => {}}
        onOpenModelsSettings={() => {}}
        onOpenWorktreeSettings={() => {}}
      />
    </Window>
  ));
}
