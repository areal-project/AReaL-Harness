import { statusText, tr } from "../shared/i18n";
import { Text, View, colorScheme, effect, signal } from "nsh";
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
const notice = signal<{ message: string | (() => string) } | null>(null);

export function Notices(props?: { topOffset?: number }) {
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
    const text =
      typeof current.message === "string" ? statusText(current.message) : current.message();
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
export function notify(message: string | (() => string)) {
  notice.set({ message });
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
