import { Application } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import {
  Scroll,
  Storage,
  Text,
  View,
  cleanup,
  colorScheme,
  perfStats,
  setColorScheme,
  setFpsEnabled,
  setFpsMode,
  signal,
} from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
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

export type ShellProjectRow = {
  projectId: string;
  name?: string;
  summaries?: { items?: Array<{ id: string; name?: string }> };
};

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
    pending = pending.then(() => Storage.setItem(key, value)).catch(() => {});
    return pending;
  };
  const memoryLedgers = new Map<string, string>();
  const memoryDrafts = new Map<string, { text: string; revision: number }>();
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
        if (stored) memoryLedgers.set(key, stored);
        return stored ?? null;
      } catch {
        return null;
      }
    },
    async saveLedger(projectId, threadId, ledgerJson) {
      const key = ledgerKey(projectId, threadId);
      memoryLedgers.set(key, ledgerJson);
      await save(key, ledgerJson);
    },
    async loadDraft(projectId, threadId) {
      const key = draftKey(projectId, threadId);
      if (memoryDrafts.has(key)) return memoryDrafts.get(key) ?? null;
      try {
        const raw = await Storage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { text?: unknown; revision?: unknown };
        if (typeof parsed.text === "string" && typeof parsed.revision === "number") {
          const entry = { text: parsed.text, revision: parsed.revision };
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
      await save(key, JSON.stringify(draft));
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
  const Chat = props.slots?.chat ?? ChatFeature;
  const sidebarWidth = signal(220);
  const inspectorOpen = signal(false);
  const fpsOverlay = signal(false);
  const active = signal<{ projectId: string; threadId: string } | null>(null);
  const projects = signal<ShellProjectRow[]>([]);
  const status = signal("Connecting to Host…");
  const metrics = signal<BenchmarkMetrics>({ turnCount: 0, streaming: false });
  let disposed = false;

  // 默认开启原生 perfStats 采样（不在窗口叠加浮层，避免遮挡，可通过侧栏按钮按需展开）。
  try {
    setFpsEnabled(true);
    setFpsMode("hidden");
  } catch {
    // headless 测试环境无图形性能监视器。
  }

  const slotProps = (): ShellSlotProps => ({
    adapter: props.adapter,
    projects: projects(),
    active: active(),
    select: (target) => active.set(target),
  });
  let previous: ReturnType<typeof active>;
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
        } else if (delta)
          shellBridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta));
        const rows = parseShellProjects(shellBridge.shellProjectsJson);
        projects.set(rows);
        status.set("No conversations available");
        if (!active()) {
          if (
            previous &&
            rows.some(
              (row) =>
                row.projectId === previous?.projectId &&
                row.summaries?.items?.some((item) => item.id === previous?.threadId),
            )
          ) {
            active.set(previous);
            return;
          }
          const first = rows.find((row) => row.summaries?.items?.length);
          const thread = first?.summaries?.items?.[0];
          if (first && thread) active.set({ projectId: first.projectId, threadId: thread.id });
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
        size={sidebarWidth()}
        minSize={MIN_SIDEBAR_WIDTH}
        maxSize={MAX_SIDEBAR_WIDTH}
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
          AReaL NSH
        </Text>
        <StatusPill
          label={props.demo ? "Benchmark Demo" : "Local Host"}
          tone={props.demo ? "accent" : "success"}
        />
        <StatusPill label={`Sidebar: ${sidebarWidth()}px`} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
          <ActionButton label="Narrow" onPress={() => adjustSidebar(-24)} />
          <ActionButton testID="sidebar.resize" label="Widen" onPress={() => adjustSidebar(24)} />
          <ActionButton
            label={colorScheme() === "dark" ? "Light Theme" : "Dark Theme"}
            onPress={toggleTheme}
          />
          <ActionButton
            label={inspectorOpen() ? "Hide Inspector" : "Show Inspector"}
            active={inspectorOpen()}
            onPress={() => inspectorOpen.set(!inspectorOpen())}
          />
          <ActionButton
            label={fpsOverlay() ? "Hide FPS Pill" : "FPS Overlay"}
            active={fpsOverlay()}
            onPress={toggleFpsOverlay}
          />
        </View>
        <Text
          style={{
            fontSize: tokens.typography.micro,
            color: surfacePalette(colorScheme()).muted,
            marginTop: tokens.spacing.xs,
          }}
        >
          CONVERSATIONS
        </Text>
        <View style={{ gap: tokens.spacing.xs }}>
          {() =>
            props.slots?.sidebar?.(slotProps()) ??
            projects().map((project) => (
              <View
                role="group"
                accessibilityLabel="Project threads"
                testID={`sidebar.project/${encodeURIComponent(project.projectId)}`}
                style={{ gap: tokens.spacing.xs }}
              >
                {(project.summaries?.items ?? []).map((summary) => {
                  const isSelected =
                    active()?.projectId === project.projectId && active()?.threadId === summary.id;
                  return (
                    <ActionButton
                      testID={`sidebar.thread/${encodeURIComponent(project.projectId)}/${encodeURIComponent(summary.id)}`}
                      label={summary.name ?? summary.id}
                      active={isSelected}
                      variant={isSelected ? "secondary" : "ghost"}
                      onPress={() =>
                        active.set({
                          projectId: project.projectId,
                          threadId: summary.id,
                        })
                      }
                    />
                  );
                })}
              </View>
            ))
          }
        </View>
      </ResizablePanel>

      <ResizablePanel style={{ flex: 1 }}>
        {() => {
          const target = active();
          return target ? (
            <Chat
              adapter={props.adapter}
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
        {() => props.slots?.diff?.(slotProps()) ?? null}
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
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
