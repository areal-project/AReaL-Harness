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

const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 420;

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、分栏布局状态、能力投影与 Feature 入口。
 */
export function AppShell(props: AppShellProps) {
  const sidebarWidth = signal(240);
  const inspectorOpen = signal(false);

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
        <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
          <ActionButton label="Narrow" onPress={() => adjustSidebar(-24)} />
          <ActionButton label="Widen" onPress={() => adjustSidebar(24)} />
          <ActionButton
            label={inspectorOpen() ? "Hide Inspector" : "Show Inspector"}
            onPress={() => inspectorOpen.set(!inspectorOpen())}
          />
        </View>
      </View>

      <View style={{ flex: 1 }}>
        <ChatFeature
          adapter={props.adapter}
          projectId={props.projectId}
          threadId={props.threadId}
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
