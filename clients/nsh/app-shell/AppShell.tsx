import { SessionBridge } from "areal-nsh-native";
import { Text, View, cleanup, signal } from "nsh";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { ShellHostAdapter } from "../features/chat/types";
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

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、Rust Shell 状态投影、分栏布局与 Feature 入口。
 */
export function AppShell(props: AppShellProps) {
  const shellBridge = new SessionBridge();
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
        shellBridge.installShellSnapshot(
          JSON.stringify(identity),
          JSON.stringify(snapshot),
        );
      else if (delta)
        shellBridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta));
      const rows = parseShellProjects(shellBridge.shellProjectsJson);
      projects.set(rows);
      status.set("No conversations available");
      if (!active()) {
        const first = rows.find((row) => row.summaries?.items?.length);
        const thread = first?.summaries?.items?.[0];
        if (first && thread)
          active.set({ projectId: first.projectId, threadId: thread.id });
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
    <View style={{ flex: 1, flexDirection: "row" }}>
      <View
        style={{
          width: sidebarWidth(),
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
      </View>

      <View style={{ flex: 1 }}>
        {() => {
          const target = active();
          return target ? (
            <ChatFeature
              adapter={props.adapter}
              projectId={target.projectId}
              threadId={target.threadId}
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
      </View>

      {() =>
        inspectorOpen() ? (
          <View
            style={{ width: 260, padding: tokens.spacing.md, gap: tokens.spacing.sm }}
          >
            <Text style={{ fontSize: tokens.typography.title }}>Inspector</Text>
            <StatusPill
              label={props.demo ? "Mode: offline demo" : "Mode: ordinary-host-ws"}
            />
          </View>
        ) : null
      }
    </View>
  );
}
