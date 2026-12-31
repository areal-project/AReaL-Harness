import { Text, View, colorScheme } from "nsh";
import { Button } from "nsh-longbridge";
import { tr } from "../shared/i18n";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";

export type ManageSurface = "settings" | "tasks" | "trajectory";

export function ManageUnavailableCard(props: {
  surface: ManageSurface;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const title: Record<ManageSurface, string> = {
    settings: tr("Settings unavailable"),
    tasks: tr("Tasks unavailable"),
    trajectory: tr("Trajectory unavailable"),
  };
  const palette = surfacePalette(colorScheme());
  return (
    <View
      testID="manage.unavailable"
      style={{
        position: "absolute", top: 0, right: 0, bottom: 0, left: 0,
        alignItems: "center", justifyContent: "center", gap: tokens.spacing.sm,
        backgroundColor: palette.bg,
      }}
    >
      <Text style={{ color: palette.muted }}>{title[props.surface]}</Text>
      <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
        <Button
          variant="outline"
          size="sm"
          testID="manage.unavailable.retry"
          onPress={props.onRetry}
        >
          {tr("Retry")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          testID="manage.unavailable.close"
          onPress={props.onDismiss}
        >
          {tr("Go back")}
        </Button>
      </View>
    </View>
  );
}
