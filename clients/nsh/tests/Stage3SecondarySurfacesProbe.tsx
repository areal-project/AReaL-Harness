import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import {
  SettingsGroup,
  SettingsRow,
  SettingsShell,
  TaskDetailSheet,
  TaskListRow,
} from "../components/settings-kit";
import { SETTINGS_CONTENT_MAX_WIDTH, SETTINGS_NAV_WIDTH } from "../ui-kit/design";
import { WindowFocusGuard } from "../app-shell/focusGuard";
import { BrowserPane } from "../features/browser/BrowserPane";
import { SidePane } from "../features/side/SidePane";
import { TerminalPane } from "../features/terminal/TerminalPane";
import type { ShellHostAdapter } from "../features/chat/types";

mount(() => {
  const activeNav = signal("general");
  const sheetOpen = signal(false);
  const surfaceTab = signal<"settings" | "tasks" | "side" | "browser" | "terminal">("settings");
  const focusGuard = new WindowFocusGuard();

  const stubHost: ShellHostAdapter = {
    authority: () => ({
      hostId: "host-3b",
      principal: "local-desktop",
      capabilities: {
        canSend: true,
        canInterrupt: false,
        canApprove: false,
        canLoadHistory: false,
        canCheckReceipt: false,
        canManage: true,
        canManageSurface: true,
        canSurfaceBootstrap: true,
        canSideRead: true,
        canSideSubmit: true,
        canWatchSide: true,
        canTerminal: true,
        canRestartHostWhenIdle: false,
        hostRestartRequired: false,
        unavailableFeatures: [],
      },
    }),
    openThread: async () => {
      throw new Error("unused");
    },
    subscribeShell: async () => {},
    sendTurn: async () => ({ outcome: "accepted", turnId: "noop" }),
    checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
    onSessionEvent: () => () => {},
    close: () => {},
  };

  return (
    <View testID="stage3b.probe" style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 6, padding: 6 }}>
        <Button size="xs" testID="stage3b.tab.settings" onPress={() => surfaceTab.set("settings")}>
          Settings
        </Button>
        <Button size="xs" testID="stage3b.tab.tasks" onPress={() => surfaceTab.set("tasks")}>
          Tasks
        </Button>
        <Button size="xs" testID="stage3b.tab.side" onPress={() => surfaceTab.set("side")}>
          Side
        </Button>
        <Button size="xs" testID="stage3b.tab.browser" onPress={() => surfaceTab.set("browser")}>
          Browser
        </Button>
        <Button size="xs" testID="stage3b.tab.terminal" onPress={() => surfaceTab.set("terminal")}>
          Terminal
        </Button>
        <Text testID="stage3b.metrics">{`${SETTINGS_NAV_WIDTH}/${SETTINGS_CONTENT_MAX_WIDTH}`}</Text>
      </View>

      <View style={{ flex: 1 }}>
        {() => {
          const tab = surfaceTab();
          if (tab === "settings") {
            return (
              <SettingsShell
                navItems={[
                  { id: "general", label: "General" },
                  { id: "appearance", label: "Appearance" },
                ]}
                activeId={activeNav()}
                onSelect={(id) => activeNav.set(id)}
                header={{ title: "General", subtitle: "Unified 224/740 settings shell" }}
              >
                <SettingsGroup title="Workspace">
                  <SettingsRow
                    title="Default workspace"
                    description="Zero Card-in-Card hairline row"
                  />
                  <SettingsRow
                    divider
                    title="Sidebar vibrancy"
                    description="50% macOS vibrancy with blur-opaque fallback"
                  />
                </SettingsGroup>
              </SettingsShell>
            );
          }
          if (tab === "tasks") {
            return (
              <View style={{ flex: 1, padding: 12, gap: 10 }}>
                <TaskListRow
                  testID="stage3b.task.row"
                  title="Nightly build health verification"
                  scheduleText="Every day at 02:00"
                  workspaceLabel="AReaL-Harness"
                  status="completed"
                  enabled={true}
                  actions={{
                    onSelect: () => sheetOpen.set(true),
                    onRunNow: () => {},
                    onToggleEnabled: () => {},
                  }}
                />
                <TaskDetailSheet
                  testID="stage3b.task.sheet"
                  open={sheetOpen()}
                  onOpenChange={(open) => sheetOpen.set(open)}
                  title="Nightly build health verification"
                >
                  <Text testID="stage3b.task.sheet.body">Task detail body</Text>
                </TaskDetailSheet>
              </View>
            );
          }
          if (tab === "side") {
            return (
              <SidePane
                host={stubHost}
                target={{ projectId: "p-3b", threadId: "t-3b" }}
                close={() => {}}
              />
            );
          }
          if (tab === "browser") {
            return <BrowserPane close={() => {}} />;
          }
          return (
            <TerminalPane
              hostId="host-3b"
              principal="local-desktop"
              projectId="p-3b"
              threadId="t-3b"
              focusGuard={focusGuard}
              close={() => {}}
              initialPreview={{ state: "Running", output: "ready $ " }}
            />
          );
        }}
      </View>
    </View>
  );
});
