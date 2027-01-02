import { Text, View, host, mount, signal } from "nsh";
import { Window, type MenuItem } from "nsh/desktop";
import { installActions, shellActions } from "../app-shell/actions";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { RowMenu } from "../ui-kit/Workbench";

function NativeMenuProbe() {
  const log = signal("idle");
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <RowMenu
        nativePopup
        trigger={<SurfaceButton testID="nativeMenu.trigger" label="Thread row" onPress={() => {}} />}
        items={[
          {
            label: "Pin",
            symbol: "pin",
            onSelect: () => log.set("pinned"),
          },
          {
            label: "Rename",
            symbol: "pencil",
            shortcut: "mod+r",
            onSelect: () => log.set("renamed"),
          },
          {
            label: "Archive",
            symbol: "archivebox",
            disabled: true,
            onSelect: () => log.set("archived"),
          },
          {
            label: "Delete",
            symbol: "trash",
            destructive: true,
            separatorBefore: true,
            onSelect: () => log.set("deleted"),
          },
        ]}
      />
      <Text testID="nativeMenu.log">{log()}</Text>
    </View>
  );
}

function DockInstallProbe() {
  const installed = signal(true);
  const log = signal<string[]>([]);
  const entries: string[] = [];
  let lastDockItems: readonly (MenuItem | null | undefined | false)[] | null = null;
  let appMenuCleared = false;
  let dockMenuCleared = false;
  const pushLog = (entry: string) => {
    entries.push(entry);
    queueMicrotask(() => log.set([...entries]));
  };

  const actions = shellActions(
    () => pushLog("search"),
    () => pushLog("create"),
    () => pushLog("find"),
    () => pushLog("step"),
  );
  const surfaceActions = [
    {
      id: "settings" as const,
      label: "Settings…",
      shortcut: "mod+,",
      onSelect: () => pushLog("settings"),
    },
  ];

  function MountedHost() {
    installActions(actions, surfaceActions, {
      os: "macos",
      available: true,
      hasMainWindow: () => true,
      setApplicationMenu: (items) => {
        if (items === null) {
          appMenuCleared = true;
          pushLog("app:cleared");
        }
      },
      setDockMenu: (items) => {
        lastDockItems = items;
        if (items === null) {
          dockMenuCleared = true;
          pushLog("dock:cleared");
        } else {
          const labels = items
            .map((item) => (item && "label" in item ? item.label : ""))
            .filter(Boolean);
          pushLog(`dock:set:${labels.join(",")}`);
        }
      },
    });
    return <Text testID="dock.active">mounted</Text>;
  }

  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      {() => (installed() ? <MountedHost /> : <Text testID="dock.unmounted">unmounted</Text>)}
      <SurfaceButton
        testID="dock.invoke"
        label="Invoke Dock items"
        onPress={() => {
          for (const item of lastDockItems ?? []) {
            if (item && "onSelect" in item && typeof item.onSelect === "function") {
              item.onSelect();
            }
          }
        }}
      />
      <SurfaceButton
        testID="dock.dispose"
        label="Dispose"
        onPress={() => {
          installed.set(false);
        }}
      />
      <Text testID="dock.log">{log().join("|")}</Text>
    </View>
  );
}

mount(() => {
  const scene = String(host.params?.scene ?? "context");
  return (
    <Window id="main" title="Native Menu Probe" defaultSize={{ width: 640, height: 420 }}>
      {scene === "dock" ? <DockInstallProbe /> : <NativeMenuProbe />}
    </Window>
  );
});
