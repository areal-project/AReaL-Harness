import { colorScheme } from "nsh";
import { Switch, type SwitchProps } from "nsh-longbridge";
import { hairlineTokens, surfacePalette } from "../../ui-kit/desktopTokens";
import indicators from "./indicatorTokens.json";

export const settingsIndicators = (scheme: "light" | "dark") => indicators[scheme];

export function SettingsSwitch(props: Pick<SwitchProps, "checked" | "disabled" | "size" | "accessibilityLabel" | "testID" | "onChange">) {
  const colors = () => settingsIndicators(colorScheme());
  return <Switch {...props} trackStyle={{
    backgroundColor: props.checked ? colors().track : surfacePalette(colorScheme()).borderStrong,
    borderColor: props.checked ? "transparent" : hairlineTokens(colorScheme()).resting,
  }} thumbStyle={{ backgroundColor: colors().thumb }} />;
}

export function segmentedItemStyle(active: boolean) {
  const s = colorScheme(), p = surfacePalette(s), l = hairlineTokens(s);
  return { style: active ? { backgroundColor: settingsIndicators(s).segment, borderColor: l.strong } : {}, labelStyle: { color: active ? p.text : p.muted, fontWeight: (active ? "600" : "400") as "600" | "400" } };
}
