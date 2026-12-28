import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight } from "nsh-icon-lucide";
import { Text, View, colorScheme, signal } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Button, Switch, type SwitchProps } from "nsh-longbridge";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { iconClassFor } from "../../ui-kit/design";

/** 与 macOS/Electron 一致的蓝色激活态开关。 */
export function SettingsSwitch(props: SwitchProps) {
  const d = () => colorScheme() === "dark";
  return <Switch {...props} size={props.size ?? "sm"} trackStyle={{ backgroundColor: props.checked ? (d() ? "#0a84ff" : "#007aff") : d() ? "#3a3a40" : "#e4e4e7", borderColor: props.checked ? "transparent" : hairlineTokens(colorScheme()).resting }} thumbStyle={{ backgroundColor: "#ffffff" }} />;
}

/** 冷静的 Electron 分段选项样式（亮暗模式对比度 >= 7:1）。 */
export function segmentedItemStyle(active: boolean) {
  const s = colorScheme(), p = surfacePalette(s), l = hairlineTokens(s);
  return { style: active ? { backgroundColor: s === "dark" ? "#3a3a40" : "#eef0f4", borderColor: l.strong } : {}, labelStyle: { color: active ? p.text : p.muted, fontWeight: (active ? "600" : "400") as "600" | "400" } };
}

export function SettingsDisclosure(props: { title: string; testID?: string; children: JSX.Element }) {
  const open = signal(false);
  return (
    <View testID={props.testID} style={{ gap: tokens.spacing.md }}>
      <Button testID={props.testID ? `${props.testID}.toggle` : undefined} variant="ghost" size="sm" accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())} style={{ justifyContent: "flex-start", alignSelf: "flex-start", paddingLeft: 2, paddingRight: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}><Icon icon={open() ? ChevronDown : ChevronRight} size={14} class={iconClassFor(colorScheme(), "muted")} /><Text style={{ fontSize: tokens.typography.body - 0.5, fontWeight: "500", color: surfacePalette(colorScheme()).muted }}>{props.title}</Text></View>
      </Button>
      {() => (open() ? props.children : null)}
    </View>
  );
}
