import { BrowserPane } from "../features/browser/BrowserPane";
import { Application, Window, windowState } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import {
  Scroll,
  Storage,
  Text,
  View,
  cleanup,
  computed,
  untracked,
  colorScheme,
  perfStats,
  setColorScheme,
  setFpsEnabled,
  setFpsMode,
  signal,
} from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { installActions, shellActions } from "./actions";
import { commands } from "./commands";
import { keyOf, type Anchor, type ChatActions, type WorkbenchHost, type Target } from "./contracts";
import { Sidebar } from "../features/sidebar/Sidebar";
import {
  locate,
  navigationAfter,
  projectIndex,
  type Navigation,
  type ShellProjectRow,
} from "../features/sidebar/index";
import { ReviewPane } from "../features/diff/Review";
import { launch, surfaceUrl, type Surface, type BoundSession } from "../features/surfaces/launch";
import { Notices, notify } from "../ui-kit/Workbench";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { BenchmarkMetrics } from "../features/chat/benchmarkFixtures";
import type { ShellHostAdapter, ThreadPersistenceStore } from "../features/chat/types";
import { ActionButton, MetricRow, StatusPill } from "../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../ui-kit/tokens";

export type ShellSlotProps = {
  adapter: ShellHostAdapter;
  projects: ShellProjectRow[];
  active: { projectId: string; threadId: string } | null;
  select(target: { projectId: string; threadId: string }): void;
};
export type AppShellProps = {
  slots?: Partial<
    Record<
      "sidebar" | "diff" | "surfaces",
      (props: ShellSlotProps) => ReturnType<typeof ChatFeature>
    >
  > & { chat?: typeof ChatFeature };
  adapter: ShellHostAdapter;
  demo: boolean;
};

export type { ShellProjectRow };
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 420;

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function parseShellProjects(raw: string): ShellProjectRow[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ShellProjectRow[]) : [];
  } catch {
    return [];
  }
}

function formatMemoryMiB(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "measuring…";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 跨 Thread 切换和进程重启的未决账本/草稿存储：内存即时命中 + NSH Storage 落盘。 */
export function createThreadPersistenceStore(namespace: string): ThreadPersistenceStore & {
  flush(): Promise<void>;
} {
  let pending = Promise.resolve();
  const save = (key: string, value: string) => {
    // Storage 异步完成，按编辑顺序提交，退出时等待已入队的保存。
    const write = pending.then(() => Storage.setItem(key, value));
    pending = write.catch(() => {});
    return write;
  };
  const memoryLedgers = new Map<string, string>();
  type Draft = Parameters<ThreadPersistenceStore["saveDraft"]>[2];
  const memoryDrafts = new Map<string, Draft>();
  const ledgerKey = (projectId: string, threadId: string) =>
    JSON.stringify(["areal:nsh", namespace, "ledger", projectId, threadId]);
  const draftKey = (projectId: string, threadId: string) =>
    JSON.stringify(["areal:nsh", namespace, "draft", projectId, threadId]);

  return {
    flush: () => pending,
    async loadLedger(projectId, threadId) {
      const key = ledgerKey(projectId, threadId);
      if (memoryLedgers.has(key)) return memoryLedgers.get(key) ?? null;
      try {
        const stored = await Storage.getItem(key);
        if (memoryLedgers.has(key)) return memoryLedgers.get(key) ?? null;
        if (stored) memoryLedgers.set(key, stored);
        return stored ?? null;
      } catch {
        return null;
      }
    },
    async saveLedger(projectId, threadId, ledgerJson) {
      const key = ledgerKey(projectId, threadId);
      await save(key, ledgerJson);
      memoryLedgers.set(key, ledgerJson);
    },
    async loadDraft(projectId, threadId) {
      const key = draftKey(projectId, threadId);
      if (memoryDrafts.has(key)) return memoryDrafts.get(key) ?? null;
      try {
        const raw = await Storage.getItem(key);
        if (memoryDrafts.has(key)) return memoryDrafts.get(key) ?? null;
        if (!raw) return null;
        const parsed = JSON.parse(raw) as {
          text?: unknown;
          revision?: unknown;
          attachments?: unknown;
        };
        if (typeof parsed.text === "string" && typeof parsed.revision === "number") {
          const entry: Draft = {
            text: parsed.text,
            revision: parsed.revision,
            ...(Array.isArray(parsed.attachments) ? { attachments: parsed.attachments } : {}),
          };
          memoryDrafts.set(key, entry);
          return entry;
        }
      } catch {
        // 忽略损坏草稿。
      }
      return null;
    },
    async saveDraft(projectId, threadId, draft) {
      const key = draftKey(projectId, threadId);
      memoryDrafts.set(key, draft);
      await save(key, JSON.stringify(draft)).catch(() =>
        notify("Draft kept in memory. Storage unavailable."),
      );
    },
  };
}

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、Rust Shell 状态投影、可拖动分栏、
 * 实时原生 FPS/内存观测与持久化账本。
 */
export function AppShell(props: AppShellProps) {
  const shellBridge = new SessionBridge();
  let threadStore: ReturnType<typeof createThreadPersistenceStore>;
  const Chat: (
    props: Parameters<typeof ChatFeature>[0] & ChatActions,
  ) => ReturnType<typeof ChatFeature> = props.slots?.chat ?? ChatFeature;
  const host: WorkbenchHost = props.adapter;
  const sidebarWidth = signal(220);
  const browserOpen = signal(false);
  const browserSession = signal("");
  const inspectorOpen = signal(false);
  const fpsOverlay = signal(false);
  const active = signal<{ projectId: string; threadId: string } | null>(null);
  const projects = signal<ShellProjectRow[]>([]);
  const status = signal("Connecting to Host…");
  const metrics = signal<BenchmarkMetrics>({ turnCount: 0, streaming: false });
  let disposed = false;

  // 只在离线演示中采样性能。
  try {
    setFpsEnabled(props.demo);
    setFpsMode("hidden");
  } catch {
    // headless 测试环境无图形性能监视器。
  }

  const navigation = signal<Navigation[]>([]);
  const groups = computed(() => projectIndex(projects(), navigation()));
  const palette = signal(false);
  const busy = signal("");
  const findOpen = signal(false);
  const step = signal<ChatActions["findStepSignal"]>(undefined);
  const focus = signal(0);
  const turns = signal<string[]>([]);
  const anchors = new Map<string, Anchor>();
  let connection = "",
    generation = "";
  let switchId = 0;
  const select = async (target: Target) => {
    const id = ++switchId;
    if (!locate(groups(), target)) return;
    await threadStore.flush();
    if (disposed || id !== switchId || !locate(groups(), target)) return;
    findOpen.set(false);
    step.set(undefined);
    if (!active() || keyOf(active()!) !== keyOf(target)) {
      turns.set([]);
      active.set(target);
    }
    focus.update((n) => n + 1);
  };
  const mutations = commands(host, groups, select, (message) => {
    if (message === "Request declined") {
      busy.set("");
      notify(message);
    } else busy.set(message);
  });
  const actions = shellActions(
    () => palette.set(true),
    () => {
      const group =
        groups().find((g) => g.project.projectId === active()?.projectId) ?? groups()[0];
      if (!group || !host.command || !host.authority?.()?.capabilities.canSend)
        return notify("New conversation unavailable");
      void mutations.run(group);
    },
    () => findOpen.set(true),
    (direction) => {
      findOpen.set(true);
      step.set({ seq: (step()?.seq ?? 0) + 1, direction });
    },
  );
  installActions(actions);

  function bound(): BoundSession | null {
    const origin = host.httpOrigin?.();
    const target = active();
    if (!origin || !host.authority?.() || !connection || (target && !locate(groups(), target)))
      return null;
    // 网页用来源别名查找项目，草稿和会话订阅仍按原项目隔离。
    const row = locate(groups(), target);
    const webProjectId = row?.owner.id;
    if (
      row &&
      groups().some(
        (g) =>
          g.project.projectId !== target?.projectId &&
          (g.project.alias?.projectId ?? g.project.projectId) === webProjectId,
      )
    )
      return null;
    return { origin, generation, connection, target, webProjectId };
  }
  let returning: (() => Promise<void>) | undefined;
  async function openSurface(kind: Surface) {
    const session = bound();
    if (!session) return notify("Reconnect to open in browser");
    const target = session.target;
    const readDraft = async () =>
      target ? JSON.stringify(await threadStore.loadDraft(target.projectId, target.threadId)) : "";
    const draft = await readDraft();
    const anchor = target && JSON.stringify(anchors.get(keyOf(target)));
    const resume = async () => {
      const current = await readDraft();
      if (disposed) return;
      try {
        surfaceUrl(kind, session, bound());
        if (target && (current !== draft || JSON.stringify(anchors.get(keyOf(target))) !== anchor))
          return;
        if (target) focus.update((n) => n + 1);
      } catch {
        notify("Conversation changed while away");
      }
    };
    returning = resume;
    try {
      await launch(kind, session, bound);
    } catch {
      if (returning === resume) returning = undefined;
      notify("Cannot open browser. Reconnect and retry.");
    }
  }
  const stopFocus = Window.get("main")?.on("focusChange", ({ focused }) => {
    if (!focused || !returning) return;
    const run = returning;
    returning = undefined;
    void run();
  });
  function chatAdapter(target: Target): WorkbenchHost {
    return {
      ...host,
      onSessionEvent(listener) {
        return host.onSessionEvent((raw) => {
          if (disposed || active() !== target) return;
          listener(raw);
          const event = JSON.parse(raw);
          if (event.event === "session.invalidated") {
            turns.set([]);
            return;
          }
          for (const turn of event.patch?.turns ?? []) {
            if (turn.head?.id === turn.id && !turns().includes(turn.id))
              turns.set([turn.id, ...turns()]);
          }
        });
      },
      async openThread(projectId, threadId) {
        const opened = await host.openThread(projectId, threadId);
        if (!disposed && active() === target) {
          browserSession.set(opened.identity.subscriptionId);
          const thread = opened.snapshot.thread as { turns?: Array<{ id: string }> };
          turns.set((thread.turns ?? []).map((t) => t.id).reverse());
        }
        return opened;
      },
    };
  }
  const slotProps = (): ShellSlotProps => ({
    adapter: props.adapter,
    projects: projects(),
    active: active(),
    select,
  });
  let previous: ReturnType<typeof active> = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const reconnect = () => {
    clearTimeout(retry);
    if (disposed) return;
    void props.adapter
      .subscribeShell(({ snapshot, delta, ...identity }) => {
        if (disposed) return;
        if (snapshot) {
          const owner = props.adapter.authority?.();
          if (!props.demo && !owner) throw Error("Missing Host identity");
          threadStore ??= createThreadPersistenceStore(
            owner ? JSON.stringify([owner.hostId, owner.principal]) : "demo",
          );
          shellBridge.installShellSnapshot(JSON.stringify(identity), JSON.stringify(snapshot));
          connection = identity.connectionId;
          generation = identity.gatewayGeneration;
        } else if (
          !delta ||
          !shellBridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta))
        )
          return;
        navigation.set(navigationAfter(navigation(), snapshot, delta));
        const rows = parseShellProjects(shellBridge.shellProjectsJson);
        projects.set(rows);
        if (delta) mutations.updated();
        if (active() && !locate(groups(), active())) {
          switchId++;
          active.set(null);
          turns.set([]);
        }
        status.set("No conversations available");
        if (!active()) {
          const restored = locate(groups(), previous);
          const first = groups()
            .filter((group) => !group.hidden)
            .flatMap((group) => group.rows)
            .find((row) => !row.archived);
          active.set(restored?.target ?? first?.target ?? null);
          previous = null;
        }
      })
      .catch((error) => {
        if (disposed) return;
        status.set(String(error));
        retry = setTimeout(reconnect, 5000);
      });
  };
  const stop = props.adapter.onDisconnect?.(() => {
    previous = active();
    connection = "";
    switchId++;
    turns.set([]);
    mutations.reset();
    projects.set([]);
    active.set(null);
    status.set("Start AReaL Host or reconnect");
    retry = setTimeout(reconnect, 750);
  });
  reconnect();

  const unsubscribeQuit = Application.on("quit", async () => {
    props.adapter.close();
    await threadStore?.flush();
  });
  cleanup(() => {
    unsubscribeQuit();
    stopFocus?.();
    disposed = true;
    clearTimeout(retry);
    stop?.();
    props.adapter.close();
  });

  const adjustSidebar = (delta: number) => {
    sidebarWidth.set(clampSidebarWidth(sidebarWidth() + delta));
  };

  const toggleTheme = () => {
    try {
      setColorScheme(colorScheme() === "dark" ? "light" : "dark");
    } catch {
      // 忽略无外观切换能力的 headless 环境。
    }
  };

  const toggleFpsOverlay = () => {
    const next = !fpsOverlay();
    fpsOverlay.set(next);
    try {
      setFpsMode(next ? "collapsed" : "hidden");
    } catch {
      // 忽略无性能浮层的环境。
    }
  };

  return (
    <ResizablePanelGroup
      axis="horizontal"
      handleStyle={{
        backgroundColor: surfacePalette(colorScheme()).borderStrong,
        width: 1,
      }}
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      <ResizablePanel
        fixed
        testID="sidebar.root"
        role="navigation"
        accessibilityLabel="Conversations"
        visible={!inspectorOpen() || (windowState()?.contentBounds.size.width ?? 1120) >= 840}
        size={sidebarWidth()}
        minSize={MIN_SIDEBAR_WIDTH}
        maxSize={Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.min(MAX_SIDEBAR_WIDTH, (windowState()?.contentBounds.size.width ?? 1120) - 380),
        )}
        onResize={(event) => sidebarWidth.set(clampSidebarWidth(event.size))}
        style={{
          padding: tokens.spacing.md,
          gap: tokens.spacing.sm,
          backgroundColor: surfacePalette(colorScheme()).sidebarBg,
        }}
      >
        <Text
          style={{
            fontSize: tokens.typography.title,
            color: surfacePalette(colorScheme()).text,
          }}
        >
          {props.demo ? "AReaL NSH" : "AReaL"}
        </Text>
        {props.demo && <StatusPill label={`Sidebar: ${sidebarWidth()}px`} />}
        {props.slots?.sidebar ? (
          () => props.slots!.sidebar!(slotProps())
        ) : (
          <Sidebar
            groups={groups()}
            active={active()}
            select={select}
            actions={actions}
            open={palette()}
            close={() => palette.set(false)}
            busy={busy()}
            manage={
              projects().length > 0 &&
              !!host.command &&
              !!host.authority?.()?.capabilities.canManage
            }
            change={(change) => {
              const group = groups().find(
                (g) => g.project.projectId === change.row.target.projectId,
              );
              if (group) void mutations.run(group, change);
            }}
          />
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
          {!props.demo && (
            <ActionButton label="Bots" variant="ghost" onPress={() => void openSurface("bots")} />
          )}
          {!props.demo && (
            <ActionButton
              label="Trajectory"
              variant="ghost"
              onPress={() => void openSurface("trajectory")}
            />
          )}
          {!props.demo && (
            <ActionButton
              label="Browser"
              testID="browser.toggle"
              active={browserOpen() && inspectorOpen()}
              onPress={() => {
                if (browserOpen() && inspectorOpen()) inspectorOpen.set(false);
                else {
                  browserOpen.set(true);
                  inspectorOpen.set(true);
                }
              }}
            />
          )}
          <ActionButton
            label={
              inspectorOpen() && !browserOpen()
                ? "Hide Inspector"
                : props.demo
                  ? "Show Inspector"
                  : "Changes"
            }
            active={inspectorOpen() && !browserOpen()}
            onPress={() => {
              inspectorOpen.set(browserOpen() || !inspectorOpen());
              browserOpen.set(false);
            }}
          />
          <ActionButton
            label={colorScheme() === "dark" ? "Light Theme" : "Dark Theme"}
            onPress={toggleTheme}
          />
          <ActionButton label="Narrow" onPress={() => adjustSidebar(-24)} />
          <ActionButton testID="sidebar.resize" label="Widen" onPress={() => adjustSidebar(24)} />
          {props.demo && (
            <ActionButton
              label={fpsOverlay() ? "Hide FPS Pill" : "FPS Overlay"}
              onPress={toggleFpsOverlay}
            />
          )}
        </View>
      </ResizablePanel>

      <ResizablePanel style={{ flex: 1 }}>
        {() => {
          const target = active();
          return target ? (
            <Chat
              adapter={chatAdapter(target)}
              findOpen={findOpen()}
              findStepSignal={step()}
              onFindClose={() => findOpen.set(false)}
              focusComposerSignal={focus()}
              onAnchorChange={(anchor) => {
                if (active() === target) anchors.set(keyOf(target), anchor);
              }}
              restoreAnchor={
                anchors.has(keyOf(target))
                  ? { threadId: target.threadId, ...anchors.get(keyOf(target))! }
                  : null
              }
              projectId={target.projectId}
              threadId={target.threadId}
              demo={props.demo}
              store={threadStore}
              onBenchmarkMetrics={(next) => metrics.set(next)}
              capabilities={
                props.adapter.authority?.()?.capabilities ?? {
                  canSend: true,
                  canLoadHistory: false,
                  canCheckReceipt: true,
                }
              }
            />
          ) : (
            <View style={{ flex: 1, padding: tokens.spacing.lg }}>
              <Text style={{ color: surfacePalette(colorScheme()).muted }}>{status()}</Text>
              <ActionButton label="Reconnect" onPress={reconnect} />
            </View>
          );
        }}
        {() => props.slots?.surfaces?.(slotProps()) ?? null}
        <Notices />
      </ResizablePanel>

      <ResizablePanel
        fixed
        size={280}
        minSize={220}
        maxSize={400}
        visible={inspectorOpen()}
        style={{
          padding: tokens.spacing.md,
          gap: tokens.spacing.sm,
          backgroundColor: surfacePalette(colorScheme()).sidebarBg,
        }}
      >
        {() => {
          if (!inspectorOpen()) return null;
          if (props.slots?.diff) return props.slots.diff(slotProps());
          const target = active();
          const project = untracked(() =>
            projects().find((p) => p.projectId === target?.projectId),
          );
          if (!props.demo && (!target || !project))
            return <ActionButton label="Close changes" onPress={() => inspectorOpen.set(false)} />;
          if (browserOpen() && target && browserSession())
            return (
              <BrowserPane
                browser={host.browser?.(target.projectId, target.threadId)}
                close={() => inspectorOpen.set(false)}
              />
            );
          if (!props.demo && target && project)
            return (
              <ReviewPane
                host={host}
                target={target}
                project={project}
                turns={turns()}
                close={() => inspectorOpen.set(false)}
              />
            );
          return null;
        }}
        {props.demo && <ActionButton label="Close" onPress={() => inspectorOpen.set(false)} />}
        {props.demo && (
          <Scroll style={{ flex: 1 }}>
            <View style={{ gap: tokens.spacing.sm }}>
              <Text
                style={{
                  fontSize: tokens.typography.title,
                  color: surfacePalette(colorScheme()).text,
                }}
              >
                Inspector
              </Text>
              <StatusPill label={props.demo ? "Mode: offline demo" : "Mode: ordinary-host-ws"} />
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: surfacePalette(colorScheme()).muted,
                }}
              >
                NSH LIVE TELEMETRY
              </Text>
              {() => {
                const stats = perfStats();
                const bench = metrics();
                const fpsLabel = stats
                  ? `${Math.round(stats.fps)} fps${stats.refreshRate ? ` / ${Math.round(stats.refreshRate)} Hz` : ""}`
                  : "waiting for frames…";
                const dropLabel = stats ? `${(stats.dropped * 100).toFixed(1)}%` : "—";
                return (
                  <View style={{ gap: tokens.spacing.xs }}>
                    <MetricRow
                      label="Frame Rate"
                      value={fpsLabel}
                      hint={`Dropped frames: ${dropLabel}`}
                    />
                    <MetricRow
                      label="NSH Physical Memory"
                      value={formatMemoryMiB(stats?.memory)}
                      hint="Electron renderer working set: 401–508 MiB"
                    />
                    <MetricRow
                      label="Loaded Turns (Native List)"
                      value={`${bench.turnCount} turns`}
                      hint={
                        bench.installMs !== undefined
                          ? `Last install: ${bench.installMs} ms (Electron P50: 67.3 ms)`
                          : "Click Load 1,500 Turns to measure"
                      }
                    />
                    <MetricRow
                      label="64 KiB textAppend Stream"
                      value={
                        bench.streamSteps !== undefined
                          ? `${bench.streamSteps}/${bench.streamTotalSteps ?? 200} · ${((bench.streamWireBytes ?? 0) / 1024).toFixed(1)} KB`
                          : "Idle"
                      }
                      hint={
                        bench.streamMs !== undefined
                          ? `Elapsed: ${bench.streamMs} ms (Electron WS: 214.7 KB)`
                          : "Click Stream 64 KiB (Live) to watch Markdown stream"
                      }
                    />
                  </View>
                );
              }}
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: surfacePalette(colorScheme()).muted,
                  marginTop: tokens.spacing.xs,
                }}
              >
                WHAT TO CHECK VS ELECTRON
              </Text>
              <MetricRow
                label="1. 1,500-Turn Markdown Scroll"
                value="Load 1,500 Turns → scroll fast"
                hint="Watch FPS & dropped % in this panel."
              />
              <MetricRow
                label="2. Concurrent 64 KiB Stream + IME"
                value="Stream 64 KiB → type Chinese"
                hint="Verify Enter during Pinyin composition never sends early."
              />
              <MetricRow
                label="3. Split Pane Resize"
                value="Drag divider between panes"
                hint="Compare native AppKit frame pacing against Electron."
              />
            </View>
          </Scroll>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
