import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Button } from "nsh/base";
import { surfacePalette, tokens } from "./tokens";

export type PillTone = "neutral" | "accent" | "success" | "warning";

function pillColors(scheme: "light" | "dark", tone: PillTone) {
  const colors = surfacePalette(scheme);
  if (tone === "warning") {
    return { bg: colors.warningBg, border: colors.border, text: colors.warningText };
  }
  if (tone === "success") {
    return { bg: colors.successBg, border: colors.border, text: colors.successText };
  }
  if (tone === "accent") {
    return { bg: colors.userBubble, border: colors.userBorder, text: colors.accent };
  }
  return { bg: colors.pillBg, border: colors.border, text: colors.muted };
}

export function StatusPill(props: { label: string; tone?: PillTone }) {
  return (
    <View
      style={{
        paddingLeft: tokens.spacing.sm,
        paddingRight: tokens.spacing.sm,
        paddingTop: tokens.spacing.xs,
        paddingBottom: tokens.spacing.xs,
        borderRadius: tokens.radius.sm,
        backgroundColor: pillColors(colorScheme(), props.tone ?? "neutral").bg,
        borderWidth: 1,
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

function buttonStyle(
  scheme: "light" | "dark",
  variant: "secondary" | "primary" | "ghost",
  active: boolean,
  disabled: boolean,
) {
  const colors = surfacePalette(scheme);
  const isPrimary = variant === "primary";
  const isGhost = variant === "ghost";
  return {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: tokens.spacing.xs,
    paddingLeft: tokens.spacing.md,
    paddingRight: tokens.spacing.md,
    paddingTop: 6,
    paddingBottom: 6,
    borderRadius: tokens.radius.sm,
    borderWidth: isGhost && !active ? 0 : 1,
    borderColor: isPrimary ? colors.accent : active ? colors.accent : colors.borderStrong,
    backgroundColor: isPrimary
      ? colors.accent
      : active
        ? colors.userBubble
        : isGhost
          ? "transparent"
          : colors.surfaceElevated,
    opacity: disabled ? 0.45 : 1,
  };
}

export function ActionButton(props: {
  label: string;
  testID?: string;
  icon?: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: "secondary" | "primary" | "ghost";
  active?: boolean;
}) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      style={buttonStyle(
        colorScheme(),
        props.variant ?? "secondary",
        Boolean(props.active),
        Boolean(props.disabled),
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
          fontSize: tokens.typography.meta,
          color:
            props.variant === "primary"
              ? surfacePalette(colorScheme()).accentText
              : props.active
                ? surfacePalette(colorScheme()).accent
                : surfacePalette(colorScheme()).text,
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

export function MetricRow(props: { label: string; value: string; hint?: string }) {
  return (
    <View
      style={{
        padding: tokens.spacing.sm,
        borderRadius: tokens.radius.sm,
        backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
        borderWidth: 1,
        borderColor: surfacePalette(colorScheme()).border,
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
