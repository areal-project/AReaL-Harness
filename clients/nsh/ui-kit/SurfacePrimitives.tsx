import { Text, View, colorScheme, type ViewProps } from "nsh";
import { Icon } from "nsh-icon";
import { Button } from "nsh/base";
import { Popover, type PopoverProps } from "nsh-longbridge";
import { floatingMaterialStyle } from "./material";
import { SUBTLE_COLOR_TRANSITION } from "./design";
import { hairlineTokens, surfacePalette, surfaceShadows, tokens } from "./desktopTokens";

export type PillTone = "neutral" | "accent" | "success" | "warning";

function pillColors(scheme: "light" | "dark", tone: PillTone) {
  const colors = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  if (tone === "warning") {
    return { bg: colors.warningBg, border: line.resting, text: colors.warningText };
  }
  if (tone === "success") {
    return { bg: colors.successBg, border: line.resting, text: colors.successText };
  }
  if (tone === "accent") {
    return { bg: colors.userBubble, border: colors.userBorder, text: colors.accent };
  }
  return { bg: colors.pillBg, border: line.resting, text: colors.muted };
}

export function StatusPill(props: { label: string; tone?: PillTone }) {
  const line = () => hairlineTokens(colorScheme());
  return (
    <View
      style={{
        paddingLeft: tokens.spacing.sm,
        paddingRight: tokens.spacing.sm,
        paddingTop: tokens.spacing.xs,
        paddingBottom: tokens.spacing.xs,
        borderRadius: tokens.radius.sm,
        borderCurve: tokens.cornerCurve,
        backgroundColor: pillColors(colorScheme(), props.tone ?? "neutral").bg,
        borderWidth: line().width,
        borderColor: pillColors(colorScheme(), props.tone ?? "neutral").border,
      }}
    >
      <Text
        style={{
          fontSize: tokens.typography.meta,
          color: pillColors(colorScheme(), props.tone ?? "neutral").text,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export type SurfaceButtonVariant = "secondary" | "primary" | "ghost" | "danger";

function surfaceButtonClass(
  variant: SurfaceButtonVariant,
  active: boolean,
  compact: boolean,
): string {
  const isPrimary = variant === "primary";
  const isGhost = variant === "ghost";
  const isDanger = variant === "danger";
  const padding = compact
    ? "px-2 py-0.5"
    : isPrimary
      ? "justify-center min-w-[92px] px-4 py-[7px]"
      : "px-3 py-1.5";
  const surface = isPrimary
    ? "bg-primary border-primary hover:opacity-90 active:opacity-85"
    : isDanger
      ? "bg-surface-elevated border-destructive hover:opacity-90 active:opacity-85"
      : active
        ? "bg-nav-selected border-input hover:bg-nav-selected-hover active:bg-nav-selected-hover"
        : isGhost
          ? "bg-transparent border-transparent hover:bg-nav-hover active:bg-nav-selected-hover"
          : "bg-surface-elevated border-input hover:opacity-90 active:opacity-85";
  return `flex-row items-center gap-1 rounded-(--radius-sm) border focus-visible:border-ring disabled:opacity-45 ${padding} ${surface} ${SUBTLE_COLOR_TRANSITION}`;
}

/** 统一语义按钮原语（替代已退役旧按钮），完全基于 `nsh/base` `Button` 与单一语义 Token。 */
export function SurfaceButton(props: {
  label: string;
  testID?: string;
  accessibilityLabel?: string;
  icon?: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: SurfaceButtonVariant;
  active?: boolean;
  compact?: boolean;
}) {
  const variant = props.variant ?? "secondary";
  const active = Boolean(props.active);
  const compact = Boolean(props.compact);
  const textTone = variant === "primary"
    ? "text-primary-foreground"
    : variant === "danger"
      ? "text-destructive"
      : active
        ? "text-foreground font-medium"
        : compact && variant === "ghost"
          ? "text-muted-foreground"
          : "text-foreground";
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      class={surfaceButtonClass(variant, active, compact)}
    >
      {props.icon && (
        <Icon
          icon={props.icon}
          size={14}
          class={variant === "primary" ? "text-primary-foreground" : "text-foreground"}
        />
      )}
      <Text class={`${compact ? "text-[11px]" : "text-[12px]"} ${textTone}`}>
        {props.label}
      </Text>
    </Button>
  );
}

/** 紧凑图标按钮原语，强制提供无障碍标签与语义 0.5pt 细线状态。 */
export function IconButton(props: {
  icon: string;
  accessibilityLabel: string;
  testID?: string;
  size?: number;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`w-7 h-7 items-center justify-center rounded-(--radius-sm) border focus-visible:border-ring disabled:opacity-45 ${
        props.active
          ? "border-input bg-nav-selected hover:bg-nav-selected-hover active:bg-nav-selected-hover"
          : "border-transparent bg-transparent hover:bg-nav-hover active:bg-nav-selected-hover"
      } ${SUBTLE_COLOR_TRANSITION}`}
    >
      <Icon
        icon={props.icon}
        size={props.size ?? 14}
        class="text-foreground"
      />
    </Button>
  );
}

/** Keep Longbridge's trigger, focus handling and default panel decoration. */
export function FloatingPopover(props: Omit<PopoverProps, "style">) {
  return <Popover {...props} style={floatingMaterialStyle(colorScheme(), "native")} />;
}

/** A clipped floating card. Positioning, dismissal and focus stay with the overlay owner. */
export function FloatingSurface(props: Pick<ViewProps, "testID" | "accessibilityLabel" | "children"> & {
  width: number;
}) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      style={{
        ...floatingMaterialStyle(colorScheme(), "outlined"),
        width: props.width,
        borderRadius: tokens.radius.md,
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {props.children}
    </View>
  );
}

export function MetricRow(props: { label: string; value: string; hint?: string }) {
  const line = () => hairlineTokens(colorScheme());
  return (
    <View
      style={{
        padding: tokens.spacing.sm,
        borderRadius: tokens.radius.sm,
        borderCurve: tokens.cornerCurve,
        backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
        borderWidth: line().width,
        borderColor: line().resting,
        boxShadow: [...surfaceShadows(colorScheme()).card],
        gap: 2,
      }}
    >
      <Text class="text-[11px] text-muted-foreground">
        {props.label}
      </Text>
      <Text class="text-[14px] text-foreground">
        {props.value}
      </Text>
      {props.hint ? (
        <Text class="text-[11px] text-muted-foreground">
          {props.hint}
        </Text>
      ) : null}
    </View>
  );
}
