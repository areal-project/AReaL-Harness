import { Text, View } from "nsh";
import { tokens } from "./tokens";

export function StatusPill(props: { label: string }) {
  return (
    <View
      style={{
        paddingLeft: tokens.spacing.sm,
        paddingRight: tokens.spacing.sm,
        paddingTop: tokens.spacing.xs,
        paddingBottom: tokens.spacing.xs,
        borderRadius: tokens.radius.sm,
      }}
    >
      <Text style={{ fontSize: tokens.typography.meta }}>{props.label}</Text>
    </View>
  );
}

export function ActionButton(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <View
      onPress={props.disabled ? undefined : props.onPress}
      style={{
        paddingLeft: tokens.spacing.md,
        paddingRight: tokens.spacing.md,
        paddingTop: tokens.spacing.sm,
        paddingBottom: tokens.spacing.sm,
        borderRadius: tokens.radius.md,
      }}
    >
      <Text style={{ fontSize: tokens.typography.body }}>{props.label}</Text>
    </View>
  );
}
