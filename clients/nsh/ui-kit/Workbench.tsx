import { Text, View, colorScheme } from "nsh";
import {
  Command,
  CommandDialog,
  ContextMenu,
  DropdownMenuItem,
  Toaster,
  toast,
  type CommandItem,
} from "nsh-longbridge";
import { surfacePalette, tokens } from "./tokens";

export function Palette(props: {
  open: boolean;
  items: CommandItem[];
  query: string;
  filter: (q: string) => void;
  select: (id: string) => void;
  close: () => void;
}) {
  return (
    <CommandDialog
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) props.close();
      }}
      accessibilityLabel="Search conversations and commands"
      style={{ width: 480, backgroundColor: surfacePalette(colorScheme()).surface }}
    >
      <Command
        testID="shell.search"
        placeholder="Search conversations and commands"
        accessibilityLabel="Search conversations"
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
              No conversations match
            </Text>
          </View>
        }
      />
    </CommandDialog>
  );
}
export function Notices() {
  return (
    <Toaster
      placement="bottomLeft"
      visibleToasts={1}
      closeButton
      toastStyle={{ backgroundColor: surfacePalette(colorScheme()).surfaceElevated }}
    />
  );
}
export function notify(message: string) {
  void toast(message, { id: "workbench", testID: "shell.notice", accessibilityLabel: message });
}

type RowAction = { label: string; disabled?: boolean; onSelect: () => void };
export function RowMenu(props: { trigger: ReturnType<typeof View>; items: RowAction[] }) {
  return (
    <ContextMenu
      trigger={props.trigger}
      contentStyle={{ backgroundColor: surfacePalette(colorScheme()).surfaceElevated }}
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
