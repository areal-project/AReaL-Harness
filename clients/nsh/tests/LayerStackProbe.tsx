import { keymap, mount, signal, Text, View, type ViewRef } from "nsh";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { createHeadlessLayerStack, useLayerEntry } from "../ui-kit/layerStack";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";

export const probeStack = createHeadlessLayerStack();

export function LayerStackProbeApp() {
  const popoverOpen = signal(false);
  const menuOpen = signal(false);
  const dialogOpen = signal(false);
  const busyLock = signal(false);
  const lastFocusRestored = signal("none");
  const lastDismissReason = signal("none");
  const focusedTarget = signal("none");
  const triggerRefs: Record<string, ViewRef | null> = {};

  const restore = (name: string) => () => {
    lastFocusRestored.set(name);
    focusedTarget.set(name);
    triggerRefs[name]?.focus?.();
  };

  useLayerEntry({
    id: "layer.popover",
    kind: "popover",
    stack: probeStack,
    open: () => popoverOpen(),
    onDismiss: (reason) => {
      lastDismissReason.set(`popover:${reason}`);
      popoverOpen.set(false);
    },
    restoreFocus: restore("trigger.popover"),
  });

  useLayerEntry({
    id: "layer.menu",
    kind: "menu",
    stack: probeStack,
    open: () => menuOpen(),
    onDismiss: (reason) => {
      lastDismissReason.set(`menu:${reason}`);
      menuOpen.set(false);
    },
    restoreFocus: restore("trigger.menu"),
  });

  useLayerEntry({
    id: "layer.dialog",
    kind: "dialog",
    stack: probeStack,
    open: () => dialogOpen(),
    dismissible: () => !busyLock(),
    onDismiss: (reason) => {
      lastDismissReason.set(`dialog:${reason}`);
      dialogOpen.set(false);
    },
    restoreFocus: restore("trigger.dialog"),
  });

  const palette = surfacePalette("light");
  keymap.bind("escape", () => {
    probeStack.dismissTop("escape-key");
  }, { when: "always", overFocused: true });

  return (
    <View
      testID="layer.root"
      style={{
        flex: 1,
        padding: tokens.spacing.lg,
        gap: tokens.spacing.sm,
        backgroundColor: palette.bg,
      }}
    >
      <Text testID="layer.status">
        {() =>
          `stack=${probeStack.ids().join(",") || "empty"}|restored=${lastFocusRestored()}|reason=${lastDismissReason()}|focused=${focusedTarget()}`
        }
      </Text>
      <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
        <View
          ref={(node) => {
            triggerRefs["trigger.popover"] = node;
          }}
        >
          <SurfaceButton
            testID="trigger.popover"
            label="Open Popover"
            onPress={() => popoverOpen.set(true)}
          />
        </View>
        <View
          ref={(node) => {
            triggerRefs["trigger.menu"] = node;
          }}
        >
          <SurfaceButton
            testID="trigger.menu"
            label="Open Menu"
            onPress={() => menuOpen.set(true)}
          />
        </View>
        <View
          ref={(node) => {
            triggerRefs["trigger.dialog"] = node;
          }}
        >
          <SurfaceButton
            testID="trigger.dialog"
            label="Open Dialog"
            onPress={() => dialogOpen.set(true)}
          />
        </View>
        <SurfaceButton
          testID="toggle.busy"
          label="Toggle Busy"
          onPress={() => busyLock.set(!busyLock())}
        />
        <SurfaceButton
          testID="trigger.outside"
          label="Outside Click"
          onPress={() => probeStack.dismissOutside()}
        />
      </View>
      {() =>
        popoverOpen() ? (
          <View testID="surface.popover">
            <Text>Popover Open</Text>
          </View>
        ) : null
      }
      {() =>
        menuOpen() ? (
          <View testID="surface.menu">
            <Text>Menu Open</Text>
          </View>
        ) : null
      }
      {() =>
        dialogOpen() ? (
          <View testID="surface.dialog">
            <Text>{() => (busyLock() ? "Dialog Busy" : "Dialog Open")}</Text>
          </View>
        ) : null
      }
    </View>
  );
}

mount(() => <LayerStackProbeApp />);
