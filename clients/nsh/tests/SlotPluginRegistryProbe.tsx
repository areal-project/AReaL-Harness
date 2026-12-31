import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { DesktopShell } from "../app-shell/DesktopShell";
import registry from "../features/registry.json" with { type: "json" };
import type { AppShellSlotObserver } from "../app-shell/AppShell";
import type { ShellFrame, ShellHostAdapter } from "../features/chat/types";
import {
  LoopbackWsTransport,
  type DomainWireContext,
} from "../shared/domainTransport";
import { createFeatureI18n, uiLocale } from "../shared/i18n";
import type { SlotContext } from "../shared/slotContext";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";

const rawLogs: string[] = [];
const probeLogTick = signal(0);
let logFlushQueued = false;
const log = (entry: string) => {
  rawLogs.push(entry);
  if (!logFlushQueued) {
    logFlushQueued = true;
    queueMicrotask(() => {
      logFlushQueued = false;
      probeLogTick.update((n) => n + 1);
    });
  }
};

const notesI18n = createFeatureI18n("notes", {
  "zh-CN": {
    "Scratchpad": "速记板",
    "Scratchpad Settings": "速记设置",
    "Configure project scratchpad sync.": "配置项目速记同步。",
    "Capture Scratchpad Note": "记录速记",
    "Cold project — waiting for service": "冷项目 — 等待服务激活",
  },
});

const liveGenerations = new Map<string, string | null>([
  ["proj-a", null],
  ["proj-b", "svc-b-1"],
]);

let shellSubscriber: ((frame: ShellFrame) => void) | undefined;
let shellSeq = 0;
let unsubscribedWatchIds: string[] = [];
let watchCounter = 0;

function currentShellProjects() {
  return [
    {
      projectId: "proj-a",
      name: "Alpha Repo",
      workspace: "/tmp/alpha",
      state: liveGenerations.get("proj-a") ? "ready" : "stopped",
      ...(liveGenerations.get("proj-a")
        ? { serviceGeneration: liveGenerations.get("proj-a")! }
        : {}),
      alias: { sourceId: "local", projectId: "proj-a" },
      summaries: {
        state: "ready",
        items: [{ id: "thread-a", title: "Alpha Thread", updatedAt: 20 }],
      },
    },
    {
      projectId: "proj-b",
      name: "Beta Repo",
      workspace: "/tmp/beta",
      state: "ready",
      serviceGeneration: liveGenerations.get("proj-b")!,
      alias: { sourceId: "local", projectId: "proj-b" },
      summaries: {
        state: "ready",
        items: [{ id: "thread-b", title: "Beta Thread", updatedAt: 10 }],
      },
    },
  ];
}

function pushShellSnapshot() {
  shellSubscriber?.({
    connectionId: "conn-slot-probe",
    gatewayGeneration: "gw-slot-1",
    subscriptionId: "shell-slot-1",
    sequence: ++shellSeq,
    snapshot: {
      projects: currentShellProjects(),
      navigation: [{ sourceId: "local", state: "available", settings: {} }],
    },
  });
}

const domainTransport = new LoopbackWsTransport({
  async ensureConnected() {
    throw new Error("Already connected");
  },
});

const bookmarks = new Map<string, { revision: number; bookmarks: Record<string, unknown>[] }>();
let dropped: { commandId: string; bookmarkId: string; revision: number } | undefined;
const epoch = domainTransport.allocateConnectionEpoch();
domainTransport.notifyConnected({
  connectionEpoch: epoch,
  hostId: "host-slot-probe",
  hostGeneration: "gw-slot-1",
  connectionId: "conn-slot-probe",
  domainsV1Negotiated: true,
  nativeParent: true,
  readOnly: false,
  resolveServiceGeneration: (projectId, explicit) =>
    liveGenerations.get(projectId) ?? explicit ?? undefined,
  async rpc<T>(
    method: string,
    params: Record<string, unknown>,
    extra?: { context?: DomainWireContext; commandId?: string },
  ): Promise<T> {
    if (method === "domain.receipt" && dropped && params.commandId === dropped.commandId) {
      log("bookmarks.receipt");
      return {
        commandId: dropped.commandId, admissionState: "accepted", submissionUnknown: false,
        domain: "bookmarks", method: "upsert", target: "bookmark:" + dropped.bookmarkId,
        result: { bookmarkId: dropped.bookmarkId, revision: dropped.revision },
      } as T;
    }
    if (method.startsWith("domain.bookmarks.")) {
      const project = extra!.context!.projectId;
      const state = bookmarks.get(project) ?? { revision: 0, bookmarks: [] };
      if (method === "domain.bookmarks.watch") {
        return { subscriptionId: crypto.randomUUID(), hostGeneration: "gw-slot-1",
          baselineSeq: state.revision, snapshot: state } as T;
      }
      if (method === "domain.bookmarks.list") return state as T;
      const rows = state.bookmarks.filter(row => row.bookmarkId !== params.bookmarkId);
      const revision = state.revision + 1;
      if (method === "domain.bookmarks.upsert") rows.unshift({ ...params, revision, updatedAtMs: "1" });
      else if (method !== "domain.bookmarks.remove") throw Error(method);
      bookmarks.set(project, { revision, bookmarks: rows });
      log(method + ":" + project);
      // The Host committed, but the first write response was lost.
      if (method === "domain.bookmarks.upsert" && !dropped) {
        dropped = { commandId: extra!.commandId!, bookmarkId: String(params.bookmarkId), revision };
        throw new Error("connection lost after admission");
      }
      return { bookmarkId: params.bookmarkId, revision } as T;
    }
    if (method === "domain._ping.watch") {
      const subId = `00000000-0000-4000-8000-${String(++watchCounter).padStart(12, "0")}`;
      log(`watch.open:${extra?.context?.projectId ?? "host"}:${extra?.context?.serviceGeneration ?? "cold"}:${subId}`);
      return {
        subscriptionId: subId,
        domain: "_ping",
        method: "watch",
        hostGeneration: "gw-slot-1",
        ...(extra?.context?.serviceGeneration
          ? { serviceGeneration: extra.context.serviceGeneration }
          : {}),
        baselineSeq: 1,
        snapshot: { key: params.key, value: "ready", revision: 1 },
      } as T;
    }
    if (method === "domain.unsubscribe") {
      const subId = String(params.subscriptionId ?? "");
      unsubscribedWatchIds.push(subId);
      log(`watch.close:${subId}`);
      return { closed: true } as T;
    }
    return { ok: true } as T;
  },
});

const adapter: ShellHostAdapter = {
  domainTransport,
  async request<T>(method: string, params?: Record<string, unknown>) {
    if (method !== "desktop.command" || params?.command !== "workspace") throw Error(method);
    const req = params.request as Record<string, unknown>;
    if (req.operation === "status") return { available: false, entries: [] } as T;
    if (req.operation === "list") return { path: req.path, truncated: false, total: 0, entries: [] } as T;
    if (req.operation === "read") return { path: req.path, text: "one\ntwo\nthree", revision: "a".repeat(64) } as T;
    throw Error(String(req.operation));
  },
  authority: () => ({
    hostId: "host-slot-probe",
    principal: "local-desktop",
    nativeDesktop: true,
    capabilities: {
      canOpen: true,
      canCreate: true,
      canSend: true,
      canCheckReceipt: true,
      canLoadHistory: true,
      canManage: true,
      canManageSurface: true,
      readMethods: ["session.open", "shell.subscribe", "project.models"],
      writeMethods: ["session.send", "session.create", "command.read", "manage.command"],
    },
  }),
  httpOrigin: () => "http://127.0.0.1:42999",
  connectionIdentity: () => ({
    connectionId: "conn-slot-probe",
    generation: "gw-slot-1",
  }),
  liveServiceGeneration: (projectId: string) => liveGenerations.get(projectId) ?? null,
  async subscribeShell(listener) {
    shellSubscriber = listener;
    pushShellSnapshot();
  },
  async refreshShell() {
    pushShellSnapshot();
  },
  async openThread(projectId, threadId) {
    const svc = liveGenerations.get(projectId) ?? "svc-persisted";
    return {
      identity: {
        connectionId: "conn-slot-probe",
        gatewayGeneration: "gw-slot-1",
        subscriptionId: `sub-${projectId}-${threadId}`,
        projectId,
        serviceGeneration: svc,
        threadId,
        sequence: 1,
      },
      writable: Boolean(liveGenerations.get(projectId)),
      access: liveGenerations.get(projectId)
        ? { kind: "live" }
        : { kind: "persisted", snapshotId: `snap-${projectId}` },
      snapshot: {
        thread: {
          id: threadId,
          updatedAt: 1,
          turns: [
            {
              id: `turn-${projectId}-1`,
              status: "completed",
              items: [
                {
                  id: `a-${projectId}-1`,
                  type: "agentMessage",
                  text: `Loaded ${projectId}/${threadId}`,
                },
              ],
            },
          ],
        },
        history: { view: "own", complete: true },
      },
    };
  },
  async sendTurn() {
    return { outcome: "accepted", turnId: "turn-new" };
  },
  async checkCommandReceipt() {
    return { outcome: "accepted", turnId: "turn-recovered" };
  },
  onSessionEvent() {
    return () => {};
  },
  close() {},
};

const pendingAsyncResolvers = new Map<string, () => void>();
const projectVisitResolvers = new Map<string, Array<() => void>>();
const visibleBannerByProject = signal("none");
let slotControls: Parameters<NonNullable<AppShellSlotObserver["onSlotControlsReady"]>>[0] | null =
  null;
const mountedApp = signal(true);

const registryManifest = {
  schemaVersion: 1,
  features: {
    ...registry.features,
    bookmarks: {
      ...registry.features.bookmarks,
      enabled: true,
    },
    notes: {
      id: "notes",
      enabled: true,
      domains: ["_ping"],
      slots: {
        rightPaneTabs: [
          {
            id: "scratchpad",
            titleKey: "Scratchpad",
            icon: "Plug",
            requiresProject: true,
            requiresLiveService: false,
          },
        ],
        settingsSections: [
          {
            id: "notes-settings",
            group: "integrations",
            titleKey: "Scratchpad Settings",
            subtitleKey: "Configure project scratchpad sync.",
            icon: "Plug",
          },
        ],
        commandActions: [
          {
            id: "capture-note",
            titleKey: "Capture Scratchpad Note",
            shortcut: "mod+shift+m",
            requiresProject: true,
            requiresLiveService: false,
          },
        ],
      },
    },
  },
};

function renderScratchpadPane(ctx: SlotContext) {
  log(
    `pane.mount:${ctx.projectId ?? "none"}:${ctx.serviceGeneration ?? "cold"}:epoch=${ctx.navigationEpoch}`,
  );
  let activeSlotContext: SlotContext = ctx;
  void activeSlotContext;
  ctx.onDispose(() => {
    log(
      `pane.dispose:${ctx.projectId ?? "none"}:${ctx.serviceGeneration ?? "cold"}:current=${ctx.isCurrent()}`,
    );
  });
  ctx.registerShortcut("mod+j", () => {
    log(`pane.shortcut:${ctx.projectId ?? "none"}:epoch=${ctx.navigationEpoch}`);
  });
  if (ctx.serviceGeneration) {
    void ctx.transport
      .subscribe({
        domain: "_ping",
        method: "watch",
        scope: { kind: "project", projectId: ctx.projectId! },
        params: { key: "notes" },
        onDelta: () => {},
      })
      .catch(() => {});
  }
  const visitTag = `${ctx.projectId}:epoch=${ctx.navigationEpoch}`;
  const list = projectVisitResolvers.get(ctx.projectId ?? "none") ?? [];
  list.push(() => {
    if (ctx.isCurrent()) {
      visibleBannerByProject.set(`applied:${visitTag}`);
      log(`async.commit:${visitTag}`);
    } else {
      log(`async.dropped_stale:${visitTag}`);
    }
  });
  projectVisitResolvers.set(ctx.projectId ?? "none", list);

  return (
    <View testID="plugin.notes.pane" class="flex-1 p-3 gap-2">
      <Text testID="plugin.notes.title">{() => ctx.t("Scratchpad")}</Text>
      <Text testID="plugin.notes.meta">
        {`${ctx.projectId ?? "none"}|${ctx.serviceGeneration ?? "cold"}`}
      </Text>
      {ctx.serviceGeneration === null ? (
        <Text testID="plugin.notes.cold">{() => ctx.t("Cold project — waiting for service")}</Text>
      ) : null}
      <Text testID="plugin.notes.banner">{() => visibleBannerByProject()}</Text>
      <Button
        size="xs"
        variant="outline"
        testID="plugin.notes.imeStart"
        onPress={() => ctx.focusScope.setComposing(true)}
      >
        Start Slot IME
      </Button>
      <Button
        size="xs"
        variant="outline"
        testID="plugin.notes.imeEnd"
        onPress={() => ctx.focusScope.setComposing(false)}
      >
        End Slot IME
      </Button>
      <Button
        size="xs"
        variant="outline"
        testID="plugin.notes.tryStealFocus"
        onPress={() => {
          const decision = ctx.focusScope.restoreFocusIfSafe(() => {
            log("focus.restored");
          });
          if (!decision.allowed) {
            log(`focus.blocked:${decision.reason}`);
          }
        }}
      >
        Try Focus
      </Button>
    </View>
  );
}

function renderScratchpadSettings(ctx: SlotContext) {
  log(`settings.mount:${ctx.projectId ?? "none"}:${ctx.serviceGeneration ?? "cold"}`);
  ctx.onDispose(() => {
    log(`settings.dispose:${ctx.projectId ?? "none"}:current=${ctx.isCurrent()}`);
  });
  return (
    <View testID="plugin.notes.settings" class="gap-2">
      <Text testID="plugin.notes.settings.meta">
        {`settings:${ctx.projectId ?? "none"}|${ctx.serviceGeneration ?? "cold"}`}
      </Text>
    </View>
  );
}

const featureModules = {
  notes: {
    i18n: notesI18n.catalog,
    rightPaneTabs: {
      scratchpad: renderScratchpadPane,
    },
    settingsSections: {
      "notes-settings": renderScratchpadSettings,
    },
    commandActions: {
      "capture-note": async (ctx: SlotContext) => {
        log(`cmd.start:${ctx.projectId ?? "none"}:epoch=${ctx.navigationEpoch}`);
        ctx.onDispose(() => {
          log(`cmd.dispose:${ctx.projectId ?? "none"}:current=${ctx.isCurrent()}`);
        });
        pendingAsyncResolvers.set(`cmd:${ctx.projectId}:first`, () => {
          if (ctx.isCurrent()) {
            log(`cmd.commit:${ctx.projectId}:epoch=${ctx.navigationEpoch}`);
          } else {
            log(`cmd.dropped_stale:${ctx.projectId}:epoch=${ctx.navigationEpoch}`);
          }
        });
      },
    },
  },
};

mount(() => (
  <Window id="main" title="SlotPluginRegistryProbe" defaultSize={{ width: 1440, height: 900 }}>
    <Text testID="probe.log" class="text-[1px] text-background">
      {() => {
        probeLogTick();
        return rawLogs.join(",");
      }}
    </Text>
    <Text testID="probe.unsubs" class="text-[1px] text-background">
      {() => unsubscribedWatchIds.length.toString()}
    </Text>
    <SurfaceButton testID="probe.bookmarks" label="Toggle Bookmarks"
      onPress={() => { void slotControls?.invokeCommandAction("toggle-bookmarks"); }} />
    <SurfaceButton
      testID="probe.activateA"
      label="Activate A"
      onPress={() => {
        liveGenerations.set("proj-a", "svc-a-1");
        pushShellSnapshot();
      }}
    />
    <SurfaceButton
      testID="probe.resolveFirstA"
      label="Resolve A1"
      onPress={() => projectVisitResolvers.get("proj-a")?.[1]?.()}
    />
    <SurfaceButton
      testID="probe.resolveSecondA"
      label="Resolve A2"
      onPress={() => projectVisitResolvers.get("proj-a")?.[2]?.()}
    />
    <SurfaceButton
      testID="probe.resolveCmdA"
      label="Resolve Cmd A"
      onPress={() => pendingAsyncResolvers.get("cmd:proj-a:first")?.()}
    />
    <SurfaceButton
      testID="probe.shortcutPane"
      label="Pane Shortcut"
      onPress={() => {
        const ok = slotControls?.dispatchShortcut("mod+j") ?? false;
        log(`dispatch.mod+j:${ok}`);
      }}
    />
    <SurfaceButton
      testID="probe.shortcutCmd"
      label="Cmd Shortcut"
      onPress={() => {
        const ok = slotControls?.dispatchShortcut("mod+shift+m") ?? false;
        log(`dispatch.cmd:${ok}`);
      }}
    />
    <SurfaceButton
      testID="probe.composerImeOn"
      label="Composer IME On"
      onPress={() => slotControls?.setComposerComposing(true)}
    />
    <SurfaceButton
      testID="probe.composerImeOff"
      label="Composer IME Off"
      onPress={() => slotControls?.setComposerComposing(false)}
    />
    <SurfaceButton
      testID="probe.openSettingsPlugin"
      label="Open Settings Plugin"
      onPress={() => void slotControls?.openSettingsSection("plugin:notes-settings")}
    />
    <SurfaceButton
      testID="probe.closeSettingsPlugin"
      label="Close Settings Plugin"
      onPress={() => slotControls?.closeSettings()}
    />
    <SurfaceButton
      testID="probe.localeZh"
      label="zh-CN"
      onPress={() => uiLocale.set("zh-CN")}
    />
    <SurfaceButton
      testID="probe.localeEn"
      label="en"
      onPress={() => uiLocale.set("en")}
    />
    <SurfaceButton
      testID="probe.unmountShell"
      label="Unmount Shell"
      onPress={() => mountedApp.set(false)}
    />
    {() =>
      mountedApp() ? (
        <DesktopShell
          adapter={adapter}
          demo={false}
          enableDevDemoPlugins
          featureRegistryManifest={registryManifest}
          featureModules={featureModules}
          slotObserver={{
            onSlotControlsReady: (controls) => {
              slotControls = controls;
            },
          }}
        />
      ) : (
        <Text testID="probe.unmounted">Shell Unmounted</Text>
      )
    }
  </Window>
));
