import { colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Search } from "nsh-icon-lucide";
import {
  Input,
  InputGroup,
  InputGroupAddon,
  Switch,
  type InputProps,
  type SwitchProps,
} from "nsh-longbridge";
import { iconClassFor } from "../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import indicators from "./indicatorTokens.json";

export const settingsIndicators = (scheme: "light" | "dark") => indicators[scheme];

type SettingsSwitchProps = Pick<
  SwitchProps,
  "checked" | "disabled" | "size" | "accessibilityLabel" | "testID" | "onChange"
>;

export function SettingsSwitch(props: SettingsSwitchProps) {
  const colors = () => settingsIndicators(colorScheme());
  return <Switch {...props} trackStyle={{
    backgroundColor: props.checked ? colors().track : surfacePalette(colorScheme()).borderStrong,
    borderWidth: !props.checked && colorScheme() === "dark" ? 1 : 0,
    borderColor: props.checked ? "transparent" : colorScheme() === "dark"
      ? surfacePalette(colorScheme()).muted : hairlineTokens(colorScheme()).resting,
  }} thumbStyle={{ backgroundColor: colors().thumb }} />;
}

type SettingsSearchInputProps = Pick<
  InputProps,
  "value" | "placeholder" | "disabled" | "size" | "accessibilityLabel" | "testID" | "onChange"
>;

export function SettingsSearchInput(props: SettingsSearchInputProps) {
  return (
    <InputGroup size={props.size ?? "sm"}>
      <InputGroupAddon align="inlineStart">
        <Icon icon={Search} size={13} class={iconClassFor(colorScheme(), "muted")} />
      </InputGroupAddon>
      <Input {...props} role="search" />
    </InputGroup>
  );
}

export function elevatedTabPillColors(scheme: "light" | "dark", active: boolean) {
  const p = surfacePalette(scheme);
  const h = hairlineTokens(scheme);
  const bg = active ? p.tabSelected : "transparent";
  const fg = active ? p.text : p.muted;
  return {
    bg,
    fg,
    style: active
      ? {
          backgroundColor: bg,
          borderWidth: h.width,
          borderColor: h.resting,
          borderRadius: tokens.radius.pill,
        }
      : { borderRadius: tokens.radius.pill },
    labelStyle: {
      color: fg,
      fontWeight: (active ? "600" : "400") as "600" | "400",
    },
  };
}

export function segmentedItemStyle(active: boolean) {
  const s = colorScheme(), p = surfacePalette(s), l = hairlineTokens(s);
  return { style: active ? { backgroundColor: settingsIndicators(s).segment, borderColor: l.strong } : {}, labelStyle: { color: active ? p.text : p.muted, fontWeight: (active ? "600" : "400") as "600" | "400" } };
}
