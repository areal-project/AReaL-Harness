import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { AppShell } from "../app-shell/AppShell";
import { BrowserPane } from "../features/browser/BrowserPane";
import { Viewport, type Request } from "../features/browser/viewport";
import { ComposerQueueBar } from "../features/chat/ComposerQueueBar";
import type { Edit, Queue } from "../features/chat/composer/controller";
import type { ShellHostAdapter } from "../features/chat/types";
import { Sidebar } from "../features/sidebar/Sidebar";
import type { Group } from "../features/sidebar/index";
import { uiLocale } from "../shared/i18n";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import type { BrowserRuntimeStatus } from "../../client-ts/generated/host-protocol";

function readScene(): string {
  return String(host.params?.scene ?? "browser-clean");
}

function BrowserCleanScene() {
  uiLocale.set("en");
  const statusWithOlderVersion: BrowserRuntimeStatus = {
    phase: "ready",
    version: "136.0.0",
    digest: "sha256:current-v2",
    canManage: true,
    installedVersions: [
      { digest: "sha256:current-v2", version: "136.0.0", expandedBytes: 420_000_000 },
      { digest: "sha256:older-v1", version: "135.0.0", expandedBytes: 410_000_000 },
    ],
    expandedBytes: 830_000_000,
    bytes: 0,
    received: 0,
    restartRequired: false,
    schedulePreflight: false,
  };
  const rpc: Request = async <T,>(method: string) => {
    if (method === "browser.runtime.status") return statusWithOlderVersion as T;
    if (method === "browser.provider.status") {
      return {
        configured: "builtin",
        effective: "builtin",
        agentToolsEnabled: true,
        manualPreviewAvailable: true,
        diskConfigInvalid: false,
        restartRequired: false,
      } as T;
    }
    throw new Error(`Unexpected browser RPC: ${method}`);
  };
  const viewport = new Viewport(
    { projectId: "proj-areal", serviceGeneration: "svc-1", threadId: "thread-1" },
    rpc,
    undefined,
    undefined,
    true,
    false,
    undefined,
    true,
  );
  return (
    <View class="flex-1 bg-background p-4">
      <View class="flex-1 w-[460px] border border-border rounded-lg overflow-hidden">
        <BrowserPane browser={viewport} close={() => {}} />
      </View>
    </View>
  );
}

function QueueCleanScene() {
  uiLocale.set("en");
  const edits = signal<string[]>([]);
  const queue = signal<Queue>({
    revision: 3,
    paused: true,
    complete: true,
    items: [
      { id: "q-1", status: "pending", input: [{ type: "text", text: "First queued follow-up" }] },
      { id: "q-2", status: "pending", input: [{ type: "text", text: "Second queued follow-up" }] },
    ],
  });
  const onEdit = (edit: Edit) => {
    edits.set([...edits(), edit.kind === "edit" ? `edit:${edit.id}:${edit.text}` : `${edit.kind}:${"id" in edit ? edit.id : edit.kind === "reorder" ? edit.ids.join(",") : ""}`]);
    if (edit.kind === "reorder") {
      const byId = new Map(queue().items.map((item) => [item.id, item]));
      queue.set({
        ...queue(),
        revision: queue().revision + 1,
        items: edit.ids.map((id) => byId.get(id)!).filter(Boolean),
      });
    } else if (edit.kind === "delete") {
      queue.set({
        ...queue(),
        revision: queue().revision + 1,
        items: queue().items.filter((item) => item.id !== edit.id),
      });
    } else if (edit.kind === "edit") {
      queue.set({
        ...queue(),
        revision: queue().revision + 1,
        items: queue().items.map((item) =>
          item.id === edit.id ? { ...item, input: [{ type: "text", text: edit.text }] } : item,
        ),
      });
    }
    return Promise.resolve(true);
  };
  return (
    <View class="flex-1 bg-background p-6 justify-end gap-3">
      <Text testID="probe.queueEdits" class="text-xs text-muted-foreground">
        {() => edits().join("|")}
      </Text>
      <View class="w-[680px] self-center rounded-[20px] border border-border bg-card overflow-hidden">
        <ComposerQueueBar
          fused
          queue={queue}
          runningTurnId={() => "turn-running-1"}
          onEdit={onEdit}
        />
        <View class="px-4 py-3">
          <Text class="text-sm text-muted-foreground">
            Describe the task, @ to reference files, / for commands
          </Text>
        </View>
      </View>
    </View>
  );
}

function SidebarWidthScene() {
  uiLocale.set("en");
  const active = signal({ projectId: "proj-areal", threadId: "thread-active" });
  const groups: Group[] = [
    {
      project: { projectId: "proj-areal", workspace: "/tmp/areal" },
      name: "AReaL-Harness",
      sort: "updated_at",
      temporary: false,
      hidden: false,
      position: 0,
      rows: [
        {
          id: "proj-areal/thread-top",
          key: "proj-areal:thread-top",
          target: { projectId: "proj-areal", threadId: "thread-top" },
          owner: { id: "proj-areal" },
          title: "测试单字符回复",
          pinned: false,
          archived: false,
          running: false,
          attention: false,
          failed: false,
          updatedAt: 300,
          createdAt: 300,
          activityRank: 3,
          manual: 0,
          normalizedSearch: "测试单字符回复",
          summary: { id: "thread-top", name: "测试单字符回复", updatedAt: 300 },
        },
        {
          id: "proj-areal/thread-active",
          key: "proj-areal:thread-active",
          target: { projectId: "proj-areal", threadId: "thread-active" },
          owner: { id: "proj-areal" },
          title: "确认选择第一项 · 超长标题测试截断不与省略号重叠",
          pinned: false,
          archived: false,
          running: false,
          attention: false,
          failed: false,
          updatedAt: 200,
          createdAt: 200,
          activityRank: 2,
          manual: 1,
          normalizedSearch: "确认选择第一项",
          summary: { id: "thread-active", name: "确认选择第一项 · 超长标题测试截断不与省略号重叠", updatedAt: 200 },
        },
        {
          id: "proj-areal/thread-hover",
          key: "proj-areal:thread-hover",
          target: { projectId: "proj-areal", threadId: "thread-hover" },
          owner: { id: "proj-areal" },
          title: "澄清数字选项的含义",
          pinned: false,
          archived: false,
          running: false,
          attention: false,
          failed: false,
          updatedAt: 100,
          createdAt: 100,
          activityRank: 1,
          manual: 2,
          normalizedSearch: "澄清数字选项的含义",
          summary: { id: "thread-hover", name: "澄清数字选项的含义", updatedAt: 100 },
        },
      ],
    },
  ];
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="w-[260px] h-full border-r border-border">
        <Sidebar
          groups={groups}
          active={active()}
          select={(target) => active.set(target)}
          actions={[
            { label: "Search", shortcut: "cmd+k", onSelect: () => {} },
            { label: "New conversation", shortcut: "cmd+n", onSelect: () => {} },
          ]}
          open={false}
          close={() => {}}
          manage={true}
          change={() => {}}
          busy=""
        />
      </View>
      <View class="flex-1" />
    </View>
  );
}

function ThreadSwitchNoFlashScene() {
  uiLocale.set("en");
  const base = createProductionAdapter("chat");
  const holdOpen = signal(false);
  let releasePending: (() => void) | null = null;
  const openWait = () =>
    new Promise<void>((resolve) => {
      releasePending = resolve;
    });

  const adapter: ShellHostAdapter = {
    ...base,
    composerLive: () => true,
    composerModels: async () => ({
      projectId: "proj-areal",
      gatewayGeneration: "gen-prod-1",
      grantRevision: 1,
      features: {
        permissionPresets: true,
        permissionFullAccess: true,
        reasoningEffort: true,
      } as unknown as NonNullable<Awaited<ReturnType<NonNullable<ShellHostAdapter["composerModels"]>>>["features"]>,
      models: [
        {
          providerId: "openai",
          providerName: "OpenAI",
          modelId: "gpt-6.1-terra",
          label: "gpt-6.1-terra",
          available: true,
          isDefault: true,
          efforts: ["low", "medium", "high"] as ("low" | "medium" | "high")[],
          fast: false,
        },
      ],
    }),
    openThread: async (projectId, threadId, expectedGeneration) => {
      if (holdOpen()) {
        await openWait();
      }
      const opened = await base.openThread(projectId, threadId, expectedGeneration);
      const isReview = threadId === "thread-review";
      const snap = opened.snapshot as { thread?: { desktop?: Record<string, unknown> } };
      return {
        ...opened,
        snapshot: {
          ...opened.snapshot,
          thread: {
            ...snap.thread,
            desktop: {
              ...snap.thread?.desktop,
              configuration: {
                revision: isReview ? 12 : 10,
                readOnly: false,
                model: { providerId: "openai", modelId: "gpt-6.1-terra" },
                permissions: { fullAccessAvailable: true, reviewer: "model", resources: "deployment" },
                parameters: {
                  reasoningEffort: isReview ? "high" : "default",
                  serviceTier: "default",
                  contextWindowTokens: 200_000,
                },
                options: {
                  permissionPreset: isReview ? "fullAccess" : "autoReview",
                  readOnly: false,
                },
              },
            },
          },
        },
      };
    },
    workbenchRead: async <T,>(
      method: Parameters<NonNullable<ShellHostAdapter["workbenchRead"]>>[0],
      params?: Record<string, unknown>,
    ) => {
      if (method === "desktop.command" && params?.command === "manage") {
        const req = params.request as { operation: string; threadId?: string };
        const threadId = req.threadId ?? "thread-chrome";
        const isReview = threadId === "thread-review";
        const cfg = {
          revision: isReview ? 12 : 10,
          readOnly: false,
          model: { providerId: "openai", modelId: "gpt-6.1-terra" },
          permissions: { fullAccessAvailable: true, reviewer: "model", resources: "deployment" },
          parameters: {
            reasoningEffort: isReview ? "high" : "default",
            serviceTier: "default",
            contextWindowTokens: 200_000,
          },
          options: {
            permissionPreset: isReview ? "fullAccess" : "autoReview",
            readOnly: false,
          },
        };
        if (req.operation === "inspect") {
          return { configuration: cfg, activeTurnId: null } as T;
        }
        if (req.operation === "context") {
          const used = isReview ? 36_000 : 84_000;
          return {
            threadId,
            contextUsage: {
              kind: "ready",
              basis: {
                provider: "openai",
                model: "gpt-6.1-terra",
                configurationRevision: cfg.revision,
                defaultModelRevision: null,
                turnId: "turn-2",
              },
              scope: { kind: "recordedHistory" },
              budget: {
                windowTokens: 200_000,
                outputReserveTokens: 16_000,
                inputLimitTokens: 184_000,
                windowSource: "provider",
              },
              estimate: {
                tokens: used,
                parts: [{ kind: "conversation", name: "Conversation History", estimatedTokens: used }],
              },
            },
            sessionUsage: {
              usage: { inputTokens: used, cachedInputTokens: 0, outputTokens: 1_200 },
              generation: {
                outputTokens: 1_200,
                durationMs: 900,
                measuredRequests: 1,
                unmeasuredRequests: 0,
                usageRequests: 1,
                missingUsageRequests: 0,
              },
              knownTurns: 1,
              unknownTurns: 0,
              partialTurns: 0,
              scope: "ownTurns",
            },
          } as T;
        }
      }
      return (base.workbenchRead ? base.workbenchRead(method, params) : {}) as T;
    },
  };

  return (
    <View class="flex-1">
      <View class="flex-row gap-2 px-3 py-1 bg-background border-b border-border">
        <Button testID="probe.holdSwitch" size="xs" variant="outline" onPress={() => holdOpen.set(true)}>
          Hold open
        </Button>
        <Button
          testID="probe.releaseSwitch"
          size="xs"
          variant="outline"
          onPress={() => {
            holdOpen.set(false);
            const fn = releasePending;
            releasePending = null;
            fn?.();
          }}
        >
          Release open
        </Button>
      </View>
      <AppShell adapter={adapter} demo={false} />
    </View>
  );
}

function CrossProjectCatalogScene() {
  uiLocale.set("en");
  const base = createProductionAdapter("chat");
  const holdOpen = signal(false);
  const catalogLog = signal<string[]>([]);
  let releaseOpen: (() => void) | null = null;
  let pendingCatalog: {
    resolve: (value: Awaited<ReturnType<NonNullable<ShellHostAdapter["composerModels"]>>>) => void;
    reject: (reason?: unknown) => void;
  } | null = null;
  let projBCatalogCalls = 0;

  const makeCatalog = (projectId: string, modelId: string) => ({
    projectId,
    gatewayGeneration: "gen-prod-1",
    grantRevision: 1,
    features: {
      permissionPresets: true,
      permissionFullAccess: true,
      reasoningEffort: true,
    } as unknown as NonNullable<Awaited<ReturnType<NonNullable<ShellHostAdapter["composerModels"]>>>["features"]>,
    models: [
      {
        providerId: "openai",
        providerName: "OpenAI",
        modelId,
        label: modelId,
        available: true,
        isDefault: true,
        efforts: ["low", "medium", "high"] as ("low" | "medium" | "high")[],
        fast: false,
      },
    ],
  });

  const makeConfig = (projectId: string) => ({
    revision: projectId === "proj-design" ? 20 : 10,
    readOnly: false,
    model: projectId === "proj-design" ? null : { providerId: "openai", modelId: "model-alpha-x" },
    permissions: { fullAccessAvailable: true, reviewer: "model", resources: "deployment" },
    parameters: {
      reasoningEffort: "default",
      serviceTier: "default",
      contextWindowTokens: 200_000,
    },
    options: {
      permissionPreset: "autoReview",
      readOnly: false,
    },
  });

  const adapter: ShellHostAdapter = {
    ...base,
    composerLive: () => true,
    composerModels: async (projectId) => {
      if (projectId === "proj-areal") {
        return makeCatalog("proj-areal", "model-alpha-x");
      }
      projBCatalogCalls += 1;
      const callNum = projBCatalogCalls;
      catalogLog.set([...catalogLog(), `req:${callNum}`]);
      if (callNum === 1) {
        return await new Promise((resolve, reject) => {
          pendingCatalog = { resolve, reject };
        });
      }
      catalogLog.set([...catalogLog(), `ok:${callNum}`]);
      return makeCatalog("proj-design", "model-beta-y");
    },
    openThread: async (projectId, threadId, expectedGeneration) => {
      if (holdOpen()) {
        await new Promise<void>((resolve) => {
          releaseOpen = resolve;
        });
      }
      const opened = await base.openThread(projectId, threadId, expectedGeneration);
      const snap = opened.snapshot as { thread?: { desktop?: Record<string, unknown> } };
      return {
        ...opened,
        snapshot: {
          ...opened.snapshot,
          thread: {
            ...snap.thread,
            desktop: {
              ...snap.thread?.desktop,
              configuration: makeConfig(projectId),
            },
          },
        },
      };
    },
    workbenchRead: async <T,>(
      method: Parameters<NonNullable<ShellHostAdapter["workbenchRead"]>>[0],
      params?: Record<string, unknown>,
    ) => {
      if (method === "desktop.command" && params?.command === "manage") {
        const req = params.request as { operation: string; threadId?: string };
        const projectId =
          req.threadId === "thread-tokens" || req.threadId === "thread-empty"
            ? "proj-design"
            : "proj-areal";
        if (req.operation === "inspect") {
          return { configuration: makeConfig(projectId), activeTurnId: null } as T;
        }
      }
      return (base.workbenchRead ? base.workbenchRead(method, params) : {}) as T;
    },
  };

  return (
    <View class="flex-1">
      <View class="flex-row gap-2 px-3 py-1 bg-background border-b border-border items-center">
        <Button testID="probe.holdSwitch" size="xs" variant="outline" onPress={() => holdOpen.set(true)}>
          Hold open
        </Button>
        <Button
          testID="probe.releaseSwitch"
          size="xs"
          variant="outline"
          onPress={() => {
            holdOpen.set(false);
            const fn = releaseOpen;
            releaseOpen = null;
            fn?.();
          }}
        >
          Release open
        </Button>
        <Button
          testID="probe.rejectCatalog"
          size="xs"
          variant="outline"
          onPress={() => {
            const p = pendingCatalog;
            pendingCatalog = null;
            catalogLog.set([...catalogLog(), "rejected"]);
            p?.reject(new Error("Project B catalog unavailable"));
          }}
        >
          Reject catalog
        </Button>
        <Text testID="probe.catalogLog" class="text-xs text-muted-foreground">
          {() => catalogLog().join("|")}
        </Text>
      </View>
      <AppShell adapter={adapter} demo={false} />
    </View>
  );
}

mount(() => {
  const scene = readScene();
  return (
    <Window id="main" title="Dogfood 5 UI Bugs" defaultSize={{ width: 1280, height: 820 }}>
      {scene === "browser-clean" ? (
        <BrowserCleanScene />
      ) : scene === "queue-clean" ? (
        <QueueCleanScene />
      ) : scene === "sidebar-width" ? (
        <SidebarWidthScene />
      ) : scene === "cross-project-catalog" ? (
        <CrossProjectCatalogScene />
      ) : (
        <ThreadSwitchNoFlashScene />
      )}
    </Window>
  );
});
