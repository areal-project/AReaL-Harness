import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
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

mount(() => (
  <Window id="main" title="Native Menu Probe" defaultSize={{ width: 640, height: 420 }}>
    <NativeMenuProbe />
  </Window>
));
