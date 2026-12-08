import { SessionBridge } from "areal-nsh-native";
import { Text, View, signal } from "nsh";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { ChatHostAdapter } from "../features/chat/types";
import { ActionButton, StatusPill } from "../ui-kit/SurfacePrimitives";
import { tokens } from "../ui-kit/tokens";

export type AppShellProps = {
  adapter: ChatHostAdapter;
  projectId: string;
  threadId: string;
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
  shellBridge.installShellSnapshot(
    JSON.stringify({
      connectionId: "conn-shell",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-shell",
      sequence: 1,
    }),
    JSON.stringify({
      projects: [
        {
          projectId: props.projectId,
          name: "Workspace",
          summaries: {
            items: [
              { id: props.threadId, name: props.threadId },
              { id: `${props.threadId}-alt`, name: "Secondary Thread" },
            ],
          },
        },
      ],
      navigation: [{ sourceId: "nsh-local", sidebarRevision: 1 }],
    }),
  );

  const sidebarWidth = signal(220);
  const inspectorOpen = signal(false);
  const activeThreadId = signal(props.threadId);
  const projects = signal<ShellProjectRow[]>(parseShellProjects(shellBridge.shellProjectsJson));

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
                  onPress={() => activeThreadId.set(summary.id)}
                />
              )),
            )
          }
        </View>
      </View>

      <View style={{ flex: 1 }}>
        <ChatFeature
          adapter={props.adapter}
          projectId={props.projectId}
          threadId={activeThreadId()}
          capabilities={{
            canSend: true,
            canLoadHistory: true,
            canCheckReceipt: true,
          }}
        />
      </View>

      {() =>
        inspectorOpen() ? (
          <View style={{ width: 260, padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
            <Text style={{ fontSize: tokens.typography.title }}>Inspector</Text>
            <StatusPill label="Mode: ordinary-host-ws" />
          </View>
        ) : null
      }
    </View>
  );
}
