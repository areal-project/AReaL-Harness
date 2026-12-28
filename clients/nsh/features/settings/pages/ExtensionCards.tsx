import { Text, View, colorScheme, signal } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import type { SettingsRowProps } from "../../../components/settings-kit";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";

const { spacing, typography } = tokens;
const palette = () => surfacePalette(colorScheme());
export const selectedFill = (active: boolean) => active ? { backgroundColor: palette().userBubble } : {};
export const cardActions = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.xs } as const;

export function extensionName(name: string, id: string) {
  const label = name?.trim() && name !== id ? name.trim() : id.split("@")[0] || id;
  return /^[a-z0-9]+([-_.:][a-z0-9]+)+$/.test(label)
    ? label.split(/[-_.:]/).map(word => word[0].toUpperCase() + word.slice(1)).join(" ") : label;
}

export function ExtensionGrid(props: { children: JSX.Element[] }) {
  const width = signal(0);
  const column = () => width() >= 580 ? Math.floor((width() - spacing.md) / 2) : "100%";
  return (
    <View onLayout={e => width.set(e.bounds.size.width)}
      style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.md, paddingVertical: spacing.sm }}>
      {() => props.children.map(child => <View style={{ width: column() }}>{child}</View>)}
    </View>
  );
}

export function ExtensionCard(props: SettingsRowProps) {
  return (
    <View testID={props.testID} style={{ flexGrow: 1, padding: spacing.md, gap: spacing.sm,
      borderRadius: tokens.radius.md, borderColor: palette().borderStrong,
      borderWidth: tokens.border.hairline, backgroundColor: palette().bg }}>
      <Text style={{ fontSize: typography.body, fontWeight: "600", color: palette().text }}>{props.title}</Text>
      <Text style={{ fontSize: typography.meta, color: palette().muted, flexGrow: 1 }}>{props.description}</Text>
      {props.detail}
      {props.control}
    </View>
  );
}
