import { host, mount, signal, View } from "nsh";
import { Button } from "nsh-longbridge";
import { advancedFixtures, fixtureTurn } from "../features/chat/advancedFixtures";
import { Transcript } from "../features/chat/Transcript";
import { TurnActivityLine } from "../features/chat/TurnActivityLine";
import { TurnFileSummaryCard } from "../features/chat/TurnFileSummaryCard";
import { KeyedStore } from "../features/chat/chatFormat";
import type { LoadState } from "../features/chat/decisions";
import { ProjectlessEmptyComposer, createProjectlessDraft } from "../features/chat/ProjectlessEmptyComposer";
import type { ReadingSnapshot, ShellHostAdapter, TurnFileSummary } from "../features/chat/types";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { createRichChatFixture } from "./visual/chatStreamFixtures";
import { ReviewPane } from "../features/diff/Review";
import { SessionConfigPage } from "../features/settings/pages/BrowserSessionPluginsPages";
import { settingsCopy } from "../features/settings/copy";
import type { SharedSettingsPageContext } from "../features/settings/pages/GeneralAndAppearancePages";
import { SidePane } from "../features/side/SidePane";
import { Sidebar } from "../features/sidebar/Sidebar";
import { projectIndex } from "../features/sidebar/index";
import { TerminalPane, type TerminalChannelLike } from "../features/terminal/TerminalPane";
import { WindowFocusGuard } from "../shared/focusGuard";
import { uiLocale } from "../shared/i18n";

function readScene(): string {
  return String(host.params?.scene ?? "ghost-bars");
}

function makeFocusGuard() {
  return new WindowFocusGuard("main", {
    isAppActive: () => true,
    keyWindowId: () => "main",
  });
}

function GhostBarsAndTableScene() {
  const { adapter } = createRichChatFixture();
  const footerStatus = host.params?.footerStatus;
  const advanced = {
    ...advancedFixtures.snapshot,
    feedback: [],
    forkable: footerStatus === "completed" ? ["turn"] : [],
    trajectoryTurns: new Set(["turn"]),
  };
  const noop = () => {};
  const snapshot = signal<ReadingSnapshot>({
    threadId: "t-ghost",
    freshness: "fresh",
    generation: 1,
    writable: true,
    pendingUnknownCount: 0,
    canSend: true,
    turns: footerStatus ? [{
      ...fixtureTurn,
      status: String(footerStatus),
      items: [
        { id: "commentary", type: "agentMessage", text: "Checking the guide." },
        ...["README.md", "guide.md"].map((path) => ({
          id: path, type: "dynamicToolCall", text: "", tool: "fs_read",
          status: "completed", success: true, arguments: { path },
        })),
        ...fixtureTurn.items.filter((item) => item.id === "answer"),
        { id: "thought", type: "reasoning", text: "", summary: ["Drafting the answer"] },
      ],
    }] : [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u1", type: "userMessage", text: "Fix pricing.ts" },
          { id: "a-empty-1", type: "agentMessage", text: "" },
          { id: "a-empty-2", type: "agentMessage", text: "   \n  " },
          {
            id: "a-real",
            type: "agentMessage",
            text: [
              "### Before vs After Comparison",
              "",
              "| Feature | Before (Buggy) | After (Fixed) |",
              "| --- | --- | --- |",
              "| Logic | `Math.floor(rawDiscount)` | `roundToCents(rawDiscount)` |",
              "| Precision | Truncated to whole dollars | Rounded to exact cents |",
            ].join("\n"),
          },
        ],
      },
      {
        id: "turn-2",
        status: "inProgress",
        items: [
          { id: "u2", type: "userMessage", text: "Continue" },
          { id: "a-streaming-empty", type: "agentMessage", text: "" },
        ],
      },
    ],
  });

  return (
    <View class="flex-1 bg-background">
      <Transcript
        snapshot={snapshot}
        advanced={footerStatus ? {
          snapshot: () => advanced,
          onBeginEdit: noop, onChangeEdit: noop, onCancelEdit: noop, onSubmitEdit: noop,
          onCheckEditStatus: noop, onFork: noop, onReadUsage: noop, onRate: noop,
          onReasonChange: noop, onSubmitFeedback: noop, onCheckFeedbackStatus: noop,
          onRetryAvailability: noop, onInspectTrajectory: noop, onSelectText: noop,
          clearQuote: noop, onRowsChange: noop, onVisibleRowChange: noop, onRetryInherited: noop,
        } : undefined}
        publish={snapshot.set}
        fail={() => {}}
        workflow={new ExistingThreadWorkflow(adapter, "p1", "t-ghost")}
        chat={{
          adapter,
          projectId: "p1",
          threadId: "t-ghost",
          capabilities: {
            canSend: true,
            canInterrupt: true,
            canApprove: true,
            canCheckReceipt: true,
            canLoadHistory: false,
          },
        }}
      />
    </View>
  );
}

function LocaleAndLabelsScene() {
  uiLocale.set("en");
  const summaryCache = new KeyedStore<LoadState<TurnFileSummary>>();
  summaryCache.set("turn-zh:", {
    kind: "ready",
    value: {
      state: "unavailable",
      notice: "此 Turn/Item 无法重建完整历史版本；不会使用当前工作区替代。",
    },
  });
  const workflow = {
    actions: () => undefined,
    loadDetail: async () => {},
  } as unknown as ExistingThreadWorkflow;

  const sideHost = {
    authority: () => ({
      hostId: "h1",
      principal: "u1",
      connectionId: "c1",
      gatewayGeneration: "g1",
      capabilities: {
        canSend: true,
        canManage: true,
        canInterrupt: true,
        canAnswer: true,
        canObserve: true,
        canLoadHistory: false,
        canCheckReceipt: true,
        canSideRead: true,
        canSideSubmit: true,
      },
    }),
    openThread: async () => {
      throw Error("unused");
    },
    sideCapabilities: async () => ({ sideExecutableV2: false }),
    sideCommand: async <T,>() =>
      ({
        items: [
          {
            threadId: "side-1",
            sourceThreadId: "t1",
            policy: "sideReadOnlyV1",
            title: "Side check",
            updatedAt: 1,
          },
        ],
      }) as T,
    watchThread: async () => ({
      identity: {
        subscriptionId: "sub-side-1",
        projectId: "p1",
        threadId: "side-1",
        connectionId: "c1",
        gatewayGeneration: "g1",
        serviceGeneration: "g1",
        sequence: 1,
      },
      writable: true,
      access: { kind: "live" },
      snapshot: {
        thread: {
          id: "side-1",
          updatedAt: 2,
          conversation: { kind: "side", origin: { sourceThreadId: "t1" }, policy: "sideReadOnlyV1" },
          turns: [
            {
              id: "st-1",
              status: "completed",
              items: [
                { id: "su1", type: "userMessage", text: "What changed?" },
                {
                  id: "stool1",
                  type: "dynamicToolCall",
                  tool: "side_context_read",
                  status: "completed",
                  execution: { outcome: "succeeded" },
                },
                { id: "sa-empty", type: "agentMessage", text: "" },
                { id: "sa1", type: "agentMessage", text: "Updated rounding to cents." },
              ],
            },
          ],
        },
      },
    }),
    unwatchThread: async () => {},
    onWatchedSessionEvent: () => () => {},
  } as unknown as ShellHostAdapter;

  return (
    <View class="flex-1 bg-background p-3 gap-3">
      <TurnActivityLine
        rowKey="act-1"
        turn={{ id: "t-int", status: "interrupted", interruption: "userPause", items: [] }}
        expandedFailures={new KeyedStore<boolean>()}
      />
      <TurnFileSummaryCard
        turnId="turn-zh"
        workflow={workflow}
        summaryCache={summaryCache}
        expandedFiles={new KeyedStore<boolean>()}
      />
      <View class="flex-1 min-h-0">
        <SidePane
          host={sideHost}
          target={{ projectId: "p1", threadId: "t1" }}
          project={{ projectId: "p1", serviceGeneration: "g1", name: "demo-shop" }}
          initialSelection={{ mode: "thread", sideId: "side-1" }}
          close={() => {}}
        />
      </View>
    </View>
  );
}

function SessionConfigLongTitleScene() {
  uiLocale.set("en");
  const locale = signal<"en" | "zh-CN">("en");
  const ctx: SharedSettingsPageContext = {
    locale,
    copy: () => settingsCopy(locale()),
    caps: () => ({
      readOnly: false,
      olderHost: false,
      canWriteSession: true,
    } as never),
    host: {
      authority: () => ({
        hostId: "h1",
        principal: "u1",
        connectionId: "c1",
        gatewayGeneration: "g1",
        capabilities: { canSend: true, canManage: true, canInterrupt: true, canAnswer: true, canObserve: true },
      }),
      openThread: async () => {
        throw Error("unused");
      },
      settingsRequest: async () => ({
        configuration: {
          revision: 1,
          model: { providerId: "google_gemini", modelId: "gemini-3-flash-preview" },
          options: { permissionPreset: "autoReview", readOnly: false },
          selectedSkills: [],
        },
      }),
    } as unknown as ShellHostAdapter,
    pendingUnknowns: () => ({}),
    isLocked: () => false,
    recordUnknown: () => {},
    reconcileControl: async () => {},
    reconcileMessage: () => null,
  };

  const longTitle =
    "分支 · Please read @src/pricing.ts and fix the discount rounding bug directly in the file per docs/notes.md with comprehensive edge case coverage";

  return (
    <View class="flex-1 bg-background p-6">
      <SessionConfigPage
        ctx={ctx}
        projects={() => [
          {
            projectId: "p1",
            name: "demo-shop",
            serviceGeneration: "g1",
            threads: [{ threadId: "t-long", title: longTitle }],
          },
        ]}
        activeTarget={() => ({ projectId: "p1", threadId: "t-long" })}
      />
    </View>
  );
}

function ForkedChangesRaceScene() {
  const ready = signal(false);
  const requestCount = signal(0);
  const host = {
    request: async <T,>(_method: string, _params?: Record<string, unknown>): Promise<T> => {
      requestCount.set(requestCount() + 1);
      if (!ready()) throw Error("Review target changed");
      return {
        root: "/tmp/demo-shop",
        scope: "unstaged",
        token: "tok-fork-1",
        git: true,
        files: [
          {
            path: "src/pricing.ts",
            additions: 1,
            deletions: 3,
            hunks: [
              {
                oldStart: 10,
                oldLines: 3,
                newStart: 10,
                newLines: 1,
                lines: [
                  { kind: "del", text: "return Math.floor(raw);" },
                  { kind: "add", text: "return roundToCents(raw);" },
                ],
              },
            ],
          },
        ],
      } as T;
    },
  };

  return (
    <View class="flex-1 bg-background">
      <Button testID="probe.markThreadReady" onPress={() => ready.set(true)}>
        Mark Thread Ready
      </Button>
      <ReviewPane
        host={host}
        target={{ projectId: "p1", threadId: "t-fork-child" }}
        project={{ projectId: "p1", serviceGeneration: "g1", name: "demo-shop", workspace: "/tmp/demo-shop" }}
        turns={[]}
        threadReady={() => ready()}
        close={() => {}}
      />
    </View>
  );
}

function ScratchModelPickerScene() {
  const state = createProjectlessDraft();
  const host = {
    openThread: async () => {
      throw Error("unused");
    },
    projectlessCatalog: async () => ({
      models: [
        {
          providerId: "app_88e7de55481e4c378ca7c1b4627491fb",
          providerName: "Arena",
          modelId: "qwen3-8-flash-next",
          displayName: "Qwen3 8 Flash",
          available: true,
          isDefault: false,
        },
        {
          providerId: "app_88e7de55481e4c378ca7c1b4627491fb",
          providerName: "Arena",
          modelId: "gpt-6.1-terra",
          displayName: "GPT 6.1 Terra",
          available: true,
          isDefault: true,
        },
      ],
      lastAcceptedModel: null,
    }),
  } as unknown as ShellHostAdapter;

  return (
    <View class="flex-1 bg-background">
      <ProjectlessEmptyComposer
        host={host}
        canAddProject={true}
        busy={false}
        onAddProject={() => {}}
        state={state}
        onSubmit={async () => {}}
      />
    </View>
  );
}

function SidebarSearchScene() {
  uiLocale.set("en");
  const open = signal(false);
  const groups = projectIndex(
    [
      {
        projectId: "p1",
        serviceGeneration: "g1",
        name: "demo-shop",
        summaries: {
          state: "fresh",
          items: [
            { id: "t1", preview: "分支 · Fix discount rounding", updatedAt: 2 },
          ],
        },
      },
    ],
    [],
  );

  return (
    <View class="flex-1 bg-background">
      <Sidebar
        groups={groups}
        active={{ projectId: "p1", threadId: "t1" }}
        select={() => {}}
        actions={[
          // 模拟 focusGuard 拦截快捷键路径时，显式点击侧边栏按钮仍须打开搜索。
          { label: "Search conversations", shortcut: "mod+k", onSelect: () => {} },
          { label: "New conversation", shortcut: "mod+n", onSelect: () => {} },
        ]}
        onSearch={() => open.set(true)}
        open={open()}
        close={() => open.set(false)}
        manage={true}
        change={() => {}}
        busy=""
      />
    </View>
  );
}

function TerminalProfileDeniedScene() {
  uiLocale.set("en");
  const connectChannel = (): TerminalChannelLike => ({
    call: async (operation: string) => {
      if (operation === "processStart") {
        return JSON.stringify({
          startRejected: "COMMAND_FAILED",
          code: "COMMAND_FAILED",
          stage: "processStart",
          hostSubcode: "CONNECTION_PROCESSES_DISABLED",
          enteredPossibleDispatchZone: true,
        });
      }
      return JSON.stringify({ exists: false, terminated: true });
    },
    close: () => {},
  });

  return (
    <View class="flex-1 bg-background">
      <TerminalPane
        hostId="h1"
        principal="u1"
        projectId="p1"
        threadId="t-denied"
        focusGuard={makeFocusGuard()}
        connectChannel={connectChannel}
        close={() => {}}
      />
    </View>
  );
}

function TerminalGenericFailureScene() {
  uiLocale.set("en");
  return (
    <View class="flex-1 bg-background">
      <TerminalPane
        hostId="h1"
        principal="u1"
        projectId="p1"
        threadId="t-failed"
        focusGuard={makeFocusGuard()}
        initialPreview={{
          state: "Ready",
          rejection: "Could not start terminal · No executable login shell is available (processStart/NO_EXECUTABLE_LOGIN_SHELL)",
        }}
        close={() => {}}
      />
    </View>
  );
}

function DogfoodUiPolishProbe() {
  const scene = readScene();
  if (scene === "locale-labels") return <LocaleAndLabelsScene />;
  if (scene === "session-config-long") return <SessionConfigLongTitleScene />;
  if (scene === "forked-changes-race") return <ForkedChangesRaceScene />;
  if (scene === "scratch-model-picker") return <ScratchModelPickerScene />;
  if (scene === "sidebar-search") return <SidebarSearchScene />;
  if (scene === "terminal-profile-denied") return <TerminalProfileDeniedScene />;
  if (scene === "terminal-generic-failure") return <TerminalGenericFailureScene />;
  return <GhostBarsAndTableScene />;
}

mount(() => <DogfoodUiPolishProbe />);
