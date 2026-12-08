import { SessionBridge } from "areal-nsh-native";
import { Storage, Text, View, cleanup, signal } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { ShellHostAdapter, ThreadPersistenceStore } from "../features/chat/types";
import { ActionButton, StatusPill } from "../ui-kit/SurfacePrimitives";
import { tokens } from "../ui-kit/tokens";

export type AppShellProps = {
  adapter: ShellHostAdapter;
  demo: boolean;
};

type ShellProjectRow = {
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

/** 跨 Thread 切换和进程重启的未决账本/草稿存储：内存即时命中 + NSH Storage 落盘。 */
export function createThreadPersistenceStore(namespace: string): ThreadPersistenceStore {
  const memoryLedgers = new Map<string, string>();
  const memoryDrafts = new Map<string, { text: string; revision: number }>();
  const ledgerKey = (projectId: string, threadId: string) =>
    `areal:nsh:${namespace}:ledger:${projectId}:${threadId}`;
  const draftKey = (projectId: string, threadId: string) =>
    `areal:nsh:${namespace}:draft:${projectId}:${threadId}`;

  return {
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
      try {
        await Storage.setItem(key, ledgerJson);
      } catch {
        // 无持久化后端（如精简 headless 环境）时保留内存态。
      }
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
      try {
        await Storage.setItem(key, JSON.stringify(draft));
      } catch {
        // 忽略存储写入异常。
      }
    },
  };
}

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、Rust Shell 状态投影、可拖动分栏与持久化账本。
 */
export function AppShell(props: AppShellProps) {
  const shellBridge = new SessionBridge();
  const threadStore = createThreadPersistenceStore(props.demo ? "demo" : "live");
  const sidebarWidth = signal(220);
  const inspectorOpen = signal(false);
  const active = signal<{ projectId: string; threadId: string } | null>(null);
  const projects = signal<ShellProjectRow[]>([]);
  const status = signal("Connecting to Host…");
  let disposed = false;
  void props.adapter
    .subscribeShell(({ snapshot, delta, ...identity }) => {
      if (disposed) return;
      if (snapshot)
        shellBridge.installShellSnapshot(JSON.stringify(identity), JSON.stringify(snapshot));
      else if (delta)
        shellBridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta));
      const rows = parseShellProjects(shellBridge.shellProjectsJson);
      projects.set(rows);
      status.set("No conversations available");
      if (!active()) {
        const first = rows.find((row) => row.summaries?.items?.length);
        const thread = first?.summaries?.items?.[0];
        if (first && thread) active.set({ projectId: first.projectId, threadId: thread.id });
      }
    })
    .catch(() => status.set("Could not connect to local Host"));
  cleanup(() => {
    disposed = true;
    props.adapter.close();
  });

  const adjustSidebar = (delta: number) => {
    sidebarWidth.set(clampSidebarWidth(sidebarWidth() + delta));
  };

  return (
    <ResizablePanelGroup axis="horizontal" style={{ flex: 1 }}>
      <ResizablePanel
        fixed
        size={sidebarWidth()}
        minSize={MIN_SIDEBAR_WIDTH}
        maxSize={MAX_SIDEBAR_WIDTH}
        onResize={(event) => sidebarWidth.set(clampSidebarWidth(event.size))}
        style={{
          padding: tokens.spacing.md,
          gap: tokens.spacing.sm,
        }}
      >
        <Text style={{ fontSize: tokens.typography.title }}>AReaL NSH</Text>
        <StatusPill label={`Sidebar: ${sidebarWidth()}px`} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
          <ActionButton label="Narrow" onPress={() => adjustSidebar(-24)} />
          <ActionButton label="Widen" onPress={() => adjustSidebar(24)} />
          <ActionButton
            label={inspectorOpen() ? "Hide Inspector" : "Show Inspector"}
            onPress={() => inspectorOpen.set(!inspectorOpen())}
          />
        </View>
        <View style={{ gap: tokens.spacing.xs }}>
          {() =>
            projects().flatMap((project) =>
              (project.summaries?.items ?? []).map((summary) => (
                <ActionButton
                  label={summary.name ?? summary.id}
                  onPress={() =>
                    active.set({
                      projectId: project.projectId,
                      threadId: summary.id,
                    })
                  }
                />
              )),
            )
          }
        </View>
      </ResizablePanel>

      <ResizablePanel style={{ flex: 1 }}>
        {() => {
          const target = active();
          return target ? (
            <ChatFeature
              adapter={props.adapter}
              projectId={target.projectId}
              threadId={target.threadId}
              store={threadStore}
              capabilities={{
                canSend: true,
                canLoadHistory: false,
                canCheckReceipt: true,
              }}
            />
          ) : (
            <Text>{status()}</Text>
          );
        }}
      </ResizablePanel>

      <ResizablePanel
        fixed
        size={260}
        minSize={200}
        maxSize={380}
        visible={inspectorOpen()}
        style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}
      >
        <Text style={{ fontSize: tokens.typography.title }}>Inspector</Text>
        <StatusPill label={props.demo ? "Mode: offline demo" : "Mode: ordinary-host-ws"} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
