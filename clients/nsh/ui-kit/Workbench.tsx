import { statusText, tr } from "../shared/i18n";
import { Overlay, Text, View, cleanup, colorScheme, effect, platform, signal, type Point } from "nsh";
import { Toast, ToastStack } from "nsh/base";
import {
  Menu,
  displays,
  isAvailable as desktopAvailable,
  windowState,
  type MenuItem as NativeMenuItem,
} from "nsh/desktop";
import { createWindowToastRouter, type Notice, type NoticeWindow } from "./windowToastRouter";
import { SurfaceButton } from "./SurfacePrimitives";
import {
  Command,
  CommandDialog,
  ContextMenu,
  DropdownMenuItem,
  setTranslator,
  type CommandItem,
} from "nsh-longbridge";
import { useLayerEntry } from "./layerStack";
import { floatingMaterialStyle } from "./material";
import { surfacePalette, tokens } from "./desktopTokens";

export function Palette(props: {
  open: boolean;
  items: CommandItem[];
  query: string;
  filter: (q: string) => void;
  select: (id: string) => void;
  close: () => void;
  restoreFocus?: () => void;
}) {
  useLayerEntry({
    id: "workbench.palette",
    kind: "palette",
    open: () => props.open,
    onDismiss: () => props.close(),
    restoreFocus: props.restoreFocus,
  });

  return (
    <CommandDialog
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) props.close();
      }}
      accessibilityLabel={tr("Search conversations and commands")}
      style={{
        width: 480,
        ...floatingMaterialStyle(colorScheme(), "modal"),
      }}
    >
      <Command
        testID="shell.search"
        placeholder={tr("Search conversations and commands")}
        accessibilityLabel={tr("Search conversations")}
        filterable={false}
        items={props.items}
        query={props.query}
        onQueryChange={(e) => props.filter(e.query)}
        onSelect={(e) => props.select(e.id)}
        onCancel={props.close}
        searchStyle={{ color: surfacePalette(colorScheme()).text }}
        labelStyle={{ color: surfacePalette(colorScheme()).text }}
        empty={
          <View class="p-3">
            <Text class="text-muted-foreground">
              {tr("No conversations match")}
            </Text>
          </View>
        }
      />
    </CommandDialog>
  );
}
const router = createWindowToastRouter();
export const notify = router.notify;

function noticeText({ message }: Notice) {
  return typeof message === "string" ? statusText(message) : message();
}

export function Notices(props?: {
  topOffset?: number;
  rightOffset?: number | (() => number);
  windowId?: NoticeWindow;
}) {
  const id = props?.windowId ?? "main";
  const notice = signal<Notice | null>(null);
  cleanup(router.register(id, next => notice.set(next)));
  // Longbridge 的全局提示会被最上层对话框接管，两窗都在各自根节点绘制。
  const prefix = id === "native-settings" ? "settings" : "shell";
  if (id === "main") {
    effect(() => {
      const close = tr("Close");
      setTranslator((key) => (key === "close" ? close : null));
    });
  }
  const dismiss = () => notice.set(null);
  effect(() => {
    if (!notice()) return;
    const timer = setTimeout(dismiss, 5000);
    cleanup(() => clearTimeout(timer));
  });
  return () => {
    const current = notice();
    if (!current) return null;
    const text = noticeText(current);
    const right =
      typeof props?.rightOffset === "function"
        ? props.rightOffset()
        : (props?.rightOffset ?? tokens.spacing.lg);
    return (
      <Overlay style={{ top: props?.topOffset ?? (id === "main" ? 116 : 52), right }}>
        <ToastStack placement="topRight" style={{ width: 356 }} onCancel={dismiss}>
          <Toast testID={prefix + ".notice"} accessibilityLabel={text} transitionStatus="present"
            onDismissRequest={dismiss} style={{ ...floatingMaterialStyle(colorScheme()),
              borderRadius: tokens.radius.sm, padding: tokens.spacing.md, flexDirection: "row",
              alignItems: "center", gap: tokens.spacing.sm }}>
            <Text class="flex-1 text-foreground">{text}</Text>
            <SurfaceButton testID={prefix + ".notice.close"} label={tr("Close")} accessibilityLabel={tr("Close")}
              compact onPress={dismiss} />
          </Toast>
        </ToastStack>
      </Overlay>
    );
  };
}

export type RowAction = {
  label: string;
  disabled?: boolean;
  destructive?: boolean;
  symbol?: string;
  shortcut?: string;
  separatorBefore?: boolean;
  onSelect: () => void;
};

export function isHeadlessDesktop(): boolean {
  const activeDisplay = windowState()?.display ?? displays()[0];
  return activeDisplay?.name === "Headless";
}

export function canUseNativeContextMenu(options?: {
  os?: string;
  available?: boolean;
  hasPopup?: boolean;
  headless?: boolean;
}): boolean {
  const os = options?.os ?? platform.os;
  const available = options?.available ?? desktopAvailable;
  const hasPopup = options?.hasPopup ?? typeof Menu?.popup === "function";
  const headless = options?.headless ?? isHeadlessDesktop();
  return available && os === "macos" && hasPopup && !headless;
}

export function mapRowActionsToNativeMenuItems(
  items: readonly RowAction[],
): NativeMenuItem[] {
  const nativeItems: NativeMenuItem[] = [];
  for (const item of items) {
    if (item.separatorBefore && nativeItems.length > 0) {
      nativeItems.push({ type: "separator" });
    }
    const entry: NativeMenuItem = {
      label: item.label,
      onSelect: item.onSelect,
    };
    if (item.symbol) entry.symbol = item.symbol;
    if (item.shortcut) entry.shortcut = item.shortcut;
    if (item.disabled !== undefined) entry.disabled = item.disabled;
    if (item.destructive !== undefined) entry.destructive = item.destructive;
    nativeItems.push(entry);
  }
  return nativeItems;
}

export function RowMenu(props: {
  trigger: ReturnType<typeof View>;
  items: RowAction[];
  nativePopup?: boolean;
}) {
  const fallbackToOverlay = signal(false);
  const useNative = () =>
    (props.nativePopup ?? canUseNativeContextMenu()) && !fallbackToOverlay();
  const openNativePopup = async (at?: Point) => {
    try {
      await Menu.popup(mapRowActionsToNativeMenuItems(props.items), at);
    } catch {
      fallbackToOverlay.set(true);
    }
  };
  return () =>
    useNative() ? (
      <View
        onContextMenu={(event) => {
          void openNativePopup(event.pagePosition);
        }}
      >
        {props.trigger}
      </View>
    ) : (
      <ContextMenu
        trigger={props.trigger}
        contentStyle={floatingMaterialStyle(colorScheme())}
      >
        {() =>
          props.items.map((item) => (
            <DropdownMenuItem
              disabled={item.disabled}
              onSelect={item.onSelect}
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
            >
              {item.label}
            </DropdownMenuItem>
          ))
        }
      </ContextMenu>
    );
}
