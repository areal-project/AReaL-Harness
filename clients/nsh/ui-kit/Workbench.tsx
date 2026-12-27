import { statusText, tr } from "../shared/i18n";
import { Overlay, Text, View, cleanup, colorScheme, effect, signal } from "nsh";
import { Toast, ToastStack } from "nsh/base";
import { createWindowToastRouter, type Notice, type NoticeWindow } from "./windowToastRouter";
import { SurfaceButton } from "./SurfacePrimitives";
import {
  Command,
  CommandDialog,
  ContextMenu,
  DropdownMenuItem,
  ThemeScope,
  setTranslator,
  Toaster,
  toast,
  type CommandItem,
} from "nsh-longbridge";
import { useLayerEntry } from "./layerStack";
import { floatingMaterialStyle } from "./material";
import { hairlineTokens, surfacePalette, surfaceShadows, tokens } from "./desktopTokens";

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
        backgroundColor: surfacePalette(colorScheme()).modalBg,
        borderWidth: hairlineTokens(colorScheme()).width,
        borderColor: hairlineTokens(colorScheme()).strong,
        boxShadow: [...surfaceShadows(colorScheme()).modal],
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
          <View style={{ padding: tokens.spacing.md }}>
            <Text style={{ color: surfacePalette(colorScheme()).muted }}>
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

export function Notices(props?: { topOffset?: number; windowId?: NoticeWindow }) {
  const id = props?.windowId ?? "main";
  const notice = signal<Notice | null>(null);
  cleanup(router.register(id, next => notice.set(next)));
  // Longbridge 只绘制全局首个 Toaster，设置窗需在本窗根节点挂载独立的原生 Toast。
  if (id === "native-settings") {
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
      return (
        <Overlay style={{ top: 52, right: tokens.spacing.lg }}>
          <ToastStack placement="topRight" style={{ width: 356 }} onCancel={dismiss}>
            <Toast testID="settings.notice" accessibilityLabel={text} transitionStatus="present"
              onDismissRequest={dismiss} style={{ ...floatingMaterialStyle(colorScheme()),
                borderRadius: tokens.radius.sm, padding: tokens.spacing.md, flexDirection: "row",
                alignItems: "center", gap: tokens.spacing.sm }}>
              <Text style={{ flex: 1, color: surfacePalette(colorScheme()).text }}>{text}</Text>
              <SurfaceButton testID="settings.notice.close" label={tr("Close")} variant="ghost"
                compact onPress={dismiss} />
            </Toast>
          </ToastStack>
        </Overlay>
      );
    };
  }
  const clear = ({ id }: { id: string }) => {
    if (id === "workbench") notice.set(null);
  };
  effect(() => {
    const close = tr("Close");
    setTranslator((key) => (key === "close" ? close : null));
  });
  effect(() => {
    const current = notice();
    if (!current) return;
    const text = noticeText(current);
    // 同一 id 原位更新，关闭或超时后切换语言不会重放旧消息。
    void toast(text, {
      id: "workbench",
      testID: "shell.notice",
      accessibilityLabel: text,
      closeTestID: "shell.notice.close",
    });
  });
  return (
    <ThemeScope tokens={{ "toast-placement": 1, "toast-close-button-visible": 2 }}>
      <Toaster
        visibleToasts={1}
        onDismiss={clear}
        onAutoClose={clear}
        offset={{ top: props?.topOffset ?? 12 }}
        toastStyle={{
          ...floatingMaterialStyle(colorScheme()),
          borderRadius: tokens.radius.sm,
        }}
      />
    </ThemeScope>
  );
}

type RowAction = { label: string; disabled?: boolean; onSelect: () => void };
export function RowMenu(props: { trigger: ReturnType<typeof View>; items: RowAction[] }) {
  return (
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
