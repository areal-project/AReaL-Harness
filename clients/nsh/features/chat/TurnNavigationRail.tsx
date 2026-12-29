import { tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Button, ScrollArea, Tooltip } from "nsh-longbridge";
import { BREAKPOINTS, statusDotColors } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";

export type TurnNavigationRailProps = {
  gutter?: () => number;
  rail: () => AdvancedSnapshot["rail"];
  activeTurnId: () => string | undefined;
  onJump: (turnId: string) => void;
};

function railLabel(entry: AdvancedSnapshot["rail"][number]) {
  const continuation = entry.continuation;
  if (continuation?.kind === "goal") return tr("Automatic goal continuation");
  if (continuation?.kind === "turn") {
    if (continuation.number === undefined) return tr("Continue execution");
    return [tr("Continue turn {0}", continuation.number), entry.summary].filter(Boolean).join(" · ");
  }
  return entry.summary || tr("Turn {0}", entry.number);
}

function dotColorForStatus(scheme: "light" | "dark", status: string, inherited: boolean): string {
  const palette = surfacePalette(scheme);
  const dots = statusDotColors(scheme);
  if (status === "inProgress") return dots.running;
  if (status === "failed") return dots.failed;
  if (inherited) return palette.muted;
  if (status === "completed") return palette.successText;
  return palette.muted;
}

/** 轮次标记只占左侧留白。摘要由悬停提示和辅助功能提供。 */
export function TurnNavigationRail(props: TurnNavigationRailProps) {
  return (
    <View style={props.gutter ? { position: "absolute", top: 0, bottom: 0, left: 0, justifyContent: "center" } : {}}>
      {() => {
        const entries = props.rail();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        return (
          <View
            testID="chat.rail"
            role="navigation"
            accessibilityLabel={tr("Turn navigation rail")}
            style={{
              width: Math.min(168, props.gutter?.() ?? 168),
              height: Math.max(208, Math.min(16 + entries.length * 12, 420)),
              maxHeight: "100%", justifyContent: "center",
            }}
          >
            <ScrollArea style={{ width: props.gutter ? BREAKPOINTS.turnGutter : 168, maxHeight: "100%" }}>
              <View hoverStyle={{ backgroundColor: palette.surfaceElevated }}
                style={{ borderRadius: tokens.radius.pill, paddingVertical: tokens.spacing.sm }}>
                {entries.map((entry) => {
                  const active = entry.turnId === props.activeTurnId();
                  const description = tr("Turn {0}: {1}", entry.number, railLabel(entry));
                  return (
                    <Button
                      variant="ghost"
                      size="xs"
                      testID={`chat.rail.item.${entry.turnId}`}
                      accessibilityLabel={description}
                      accessibilityState={{ current: active ? "location" : undefined, selected: active }}
                      tooltip={<Tooltip>{description}</Tooltip>}
                      disabled={entry.anchor === undefined}
                      onPress={() => props.onJump(entry.turnId)}
                      style={{ width: "100%", height: props.gutter ? 12 : 28, padding: 0 }}
                    >
                      <View
                        testID={`chat.rail.dot.${entry.turnId}`}
                        style={{
                          width: 5, height: 5, borderRadius: tokens.radius.pill,
                          backgroundColor: entry.status === "failed" || entry.status === "inProgress"
                            ? dotColorForStatus(scheme, entry.status, entry.inherited)
                            : active ? palette.text : palette.faint,
                        }}
                      />
                      {props.gutter ? null : (
                        <Text style={{ flex: 1, numberOfLines: 1, textOverflow: "ellipsis", color: palette.text }}>
                          {railLabel(entry)}
                        </Text>
                      )}
                    </Button>
                  );
                })}
              </View>
            </ScrollArea>
          </View>
        );
      }}
    </View>
  );
}
