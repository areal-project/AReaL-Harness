import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Button } from "nsh/base";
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

function surfaceButtonStyle(
  scheme: "light" | "dark",
  variant: SurfaceButtonVariant,
  active: boolean,
  disabled: boolean,
  compact: boolean,
) {
  const colors = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  const shadows = surfaceShadows(scheme);
  const isPrimary = variant === "primary";
  const isGhost = variant === "ghost";
  const isDanger = variant === "danger";
  return {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: isPrimary ? ("center" as const) : undefined,
    minWidth: isPrimary ? 92 : undefined,
    gap: tokens.spacing.xs,
    paddingLeft: compact ? tokens.spacing.sm : isPrimary ? tokens.spacing.lg : tokens.spacing.md,
    paddingRight: compact ? tokens.spacing.sm : isPrimary ? tokens.spacing.lg : tokens.spacing.md,
    paddingTop: compact ? 2 : isPrimary ? 7 : 6,
    paddingBottom: compact ? 2 : isPrimary ? 7 : 6,
    borderRadius: tokens.radius.sm,
    borderWidth: isGhost && !active ? 0 : line.width,
    borderColor: isPrimary
      ? colors.accent
      : isDanger
        ? colors.dangerText
        : active
          ? line.strong
          : line.strong,
    backgroundColor: isPrimary
      ? colors.accent
      : active
        ? colors.userBubble
        : isGhost
          ? "transparent"
          : colors.surfaceElevated,
    boxShadow: isGhost ? undefined : [...shadows.button],
    opacity: disabled ? 0.45 : 1,
  };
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
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      style={surfaceButtonStyle(
        colorScheme(),
        props.variant ?? "secondary",
        Boolean(props.active),
        Boolean(props.disabled),
        Boolean(props.compact),
      )}
    >
      {props.icon && (
        <Icon
          icon={props.icon}
          size={14}
          class={
            (props.variant === "primary") !== (colorScheme() === "dark")
              ? "text-white"
              : "text-black"
          }
        />
      )}
      <Text
        style={{
          fontSize: props.compact ? tokens.typography.micro : tokens.typography.meta,
          color:
            props.variant === "primary"
              ? surfacePalette(colorScheme()).accentText
              : props.variant === "danger"
                ? surfacePalette(colorScheme()).dangerText
                : props.active
                  ? surfacePalette(colorScheme()).accent
                  : props.compact && props.variant === "ghost"
                    ? surfacePalette(colorScheme()).muted
                    : surfacePalette(colorScheme()).text,
        }}
      >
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
  const scheme = () => colorScheme();
  const colors = () => surfacePalette(scheme());
  const line = () => hairlineTokens(scheme());
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      style={{
        width: 28,
        height: 28,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: tokens.radius.sm,
        borderWidth: props.active ? line().width : 0,
        borderColor: line().strong,
        backgroundColor: props.active ? colors().navSelected : "transparent",
        opacity: props.disabled ? 0.45 : 1,
      }}
    >
      <Icon
        icon={props.icon}
        size={props.size ?? 14}
        class={scheme() === "dark" ? "text-white" : "text-neutral-900"}
      />
    </Button>
  );
}

/** 菜单/浮层触发原语，提供统一的展开无障碍语义与语义按钮样式。 */
export function MenuTrigger(props: {
  label: string;
  expanded?: boolean;
  icon?: string;
  testID?: string;
  disabled?: boolean;
  compact?: boolean;
  onPress: () => void;
}) {
  return (
    <SurfaceButton
      testID={props.testID}
      label={props.label}
      icon={props.icon}
      variant="ghost"
      active={Boolean(props.expanded)}
      compact={props.compact}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

export function MetricRow(props: { label: string; value: string; hint?: string }) {
  const line = () => hairlineTokens(colorScheme());
  return (
    <View
      style={{
        padding: tokens.spacing.sm,
        borderRadius: tokens.radius.sm,
        backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
        borderWidth: line().width,
        borderColor: line().resting,
        boxShadow: [...surfaceShadows(colorScheme()).card],
        gap: 2,
      }}
    >
      <Text
        style={{
          fontSize: tokens.typography.micro,
          color: surfacePalette(colorScheme()).muted,
        }}
      >
        {props.label}
      </Text>
      <Text
        style={{
          fontSize: tokens.typography.body,
          color: surfacePalette(colorScheme()).text,
        }}
      >
        {props.value}
      </Text>
      {props.hint ? (
        <Text
          style={{
            fontSize: tokens.typography.micro,
            color: surfacePalette(colorScheme()).muted,
          }}
        >
          {props.hint}
        </Text>
      ) : null}
    </View>
  );
}
