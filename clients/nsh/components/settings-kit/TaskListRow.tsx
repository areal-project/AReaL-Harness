import { Text, View, colorScheme } from "nsh";
import { Badge, Button, Switch } from "nsh-longbridge";
import { l2CardStyle, navSelectedFill } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { RunStatusBadge } from "./RunStatusBadge";
import type { TaskListRowActions, TaskRunStatus } from "./types";

export interface TaskListRowProps {
  title: string;
  scheduleText: string;
  workspaceLabel?: string;
  status: TaskRunStatus;
  metaText?: string;
  enabled: boolean;
  actions: TaskListRowActions;
  testID?: string;
}

export function TaskListRow(props: TaskListRowProps) {
  const palette = () => surfacePalette(colorScheme());
  const zh = () => props.actions.locale === "zh-CN";

  return (
    <View
      testID={props.testID}
      style={{
        ...l2CardStyle(colorScheme(), { expanded: props.actions.selected }),
        paddingTop: tokens.spacing.md,
        paddingBottom: tokens.spacing.md,
        paddingLeft: tokens.spacing.lg,
        paddingRight: tokens.spacing.lg,
        backgroundColor: props.actions.selected
          ? navSelectedFill(colorScheme())
          : l2CardStyle(colorScheme()).backgroundColor,
        gap: tokens.spacing.sm,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: tokens.spacing.md,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: tokens.spacing.xs }}>
          <Text
            testID={props.testID ? `${props.testID}.title` : undefined}
            style={{
              fontSize: tokens.typography.body,
              fontWeight: "600",
              color: palette().text,
              lineHeight: 20,
              numberOfLines: 2,
              textOverflow: "ellipsis",
            }}
          >
            {props.title}
          </Text>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: tokens.spacing.sm,
            }}
          >
            <Text
              style={{
                fontSize: tokens.typography.meta,
                color: palette().muted,
                lineHeight: 16,
              }}
            >
              {props.scheduleText}
            </Text>
            {() =>
              props.workspaceLabel ? (
                <Badge variant="outline">{props.workspaceLabel}</Badge>
              ) : null
            }
            <RunStatusBadge status={props.status} presentation="dot" />
            {() =>
              props.metaText ? (
                <Text
                  style={{
                    fontSize: tokens.typography.micro,
                    color: palette().muted,
                  }}
                >
                  {props.metaText}
                </Text>
              ) : null
            }
          </View>
        </View>

        <View
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: tokens.spacing.sm,
          }}
        >
          {() =>
            props.actions.onToggleEnabled ? (
              <Switch
                testID={props.testID ? `${props.testID}.toggle` : undefined}
                size="sm"
                checked={props.enabled}
                disabled={props.actions.toggleDisabled}
                accessibilityLabel={zh() ? "启用任务" : "Enable task"}
                onChange={(e) => props.actions.onToggleEnabled?.(e.checked)}
              />
            ) : null
          }
          {() =>
            props.actions.onRunNow ? (
              <Button
                testID={props.testID ? `${props.testID}.runNow` : undefined}
                variant="outline"
                size="xs"
                disabled={props.actions.runDisabled}
                onPress={() => props.actions.onRunNow?.()}
              >
                {zh() ? "立即运行" : "Run now"}
              </Button>
            ) : null
          }
          {() =>
            props.actions.onSelect ? (
              <Button
                testID={props.testID ? `${props.testID}.details` : undefined}
                variant="ghost"
                size="xs"
                iconEnd="chevron-right"
                onPress={() => props.actions.onSelect?.()}
              >
                {zh() ? "详情" : "Details"}
              </Button>
            ) : null
          }
        </View>
      </View>
    </View>
  );
}
