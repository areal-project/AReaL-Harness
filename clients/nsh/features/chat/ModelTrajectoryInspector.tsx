import { statusText, tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import {
  Activity,
  Brain,
  Clock,
  Layers,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Card,
  CardContent,
  ScrollArea,
  Separator,
  Spinner,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";
import type { modelTrajectory } from "./advancedProjection";
import { formatDurationMs, formatTokenCount, modelUsageLabel } from "./chatFormat";

type TrajectoryProjection = ReturnType<typeof modelTrajectory>;
type TrajectoryStep = TrajectoryProjection["steps"][number];

function stepMeta(role: TrajectoryStep["role"]) {
  switch (role) {
    case "system":
      return { label: tr("System"), icon: Layers, variant: "outline" as const };
    case "user":
      return { label: tr("User"), icon: MessageSquare, variant: "secondary" as const };
    case "reasoning":
      return { label: tr("Thinking"), icon: Brain, variant: "info" as const };
    case "tool-call":
      return { label: tr("Tool call"), icon: Wrench, variant: "secondary" as const };
    case "tool-result":
      return { label: tr("Tool result"), icon: Terminal, variant: "outline" as const };
    case "activity":
      return { label: tr("Activity"), icon: Clock, variant: "outline" as const };
    case "assistant":
      return { label: tr("Assistant"), icon: Sparkles, variant: "default" as const };
  }
}

function formatSafeRate(rate: number | null | undefined): string {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return "—";
  return `${rate.toFixed(1)} tok/s`;
}

export type ModelTrajectoryInspectorProps = {
  providerName?: (id: string) => string | undefined;
  trajectory: () => TrajectoryProjection | undefined;
  records: () => AdvancedSnapshot["trajectory"];
  readState?: () => "loading" | "failed" | undefined;
  onRefresh: () => void;
  onClose: () => void;
};

/**
 * 单轮模型轨迹检查器（可展开侧栏/抽屉）：
 * - 严格消费 `inspect(turnId)` 与 `readTrajectory(turnId)` 投影结果；
 * - 展示模型、用量、思考块、工具调用与结果、对应上传状态记录，不解码不透明模型上下文。
 */
export function ModelTrajectoryInspector(props: ModelTrajectoryInspectorProps) {
  return (
    <View style={{ height: "100%" }}>
      {() => {
        const traj = props.trajectory();
        if (!traj) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const readState = props.readState?.();
        const recordState = props.records();
        const matchingRecords =
          recordState?.turnId === traj.turnId ? recordState.data : [];
        const modelLabel = modelUsageLabel(traj.model, props.providerName) || tr("Unknown model");

        return (
          <Card
            testID="chat.trajectory.inspector"
            role="region"
            accessibilityLabel={tr("Model trajectory inspector")}
            style={{
              width: 360,
              height: "100%",
              backgroundColor: palette.surface,
              borderColor: palette.borderStrong,
              borderWidth: 1,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent
              style={{
                flex: 1,
                padding: tokens.spacing.sm,
                gap: tokens.spacing.sm,
              }}
            >
              {/* 顶栏 */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                  <Icon icon={Activity} size={14} class={iconClassFor(scheme, "default")} />
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {tr("Model Trajectory")}
                  </Text>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="chat.trajectory.refresh"
                    accessibilityLabel={tr("Refresh trajectory status")}
                    disabled={readState === "loading"}
                    onPress={props.onRefresh}
                  >
                    {readState === "loading" ? (
                      <Spinner size="xs" />
                    ) : (
                      <Icon icon={RefreshCw} size={13} class={iconClassFor(scheme, "muted")} />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="chat.trajectory.close"
                    accessibilityLabel={tr("Close trajectory inspector")}
                    onPress={props.onClose}
                  >
                    <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                  </Button>
                </View>
              </View>

              {/* 模型与用量摘要 */}
              <View
                testID="chat.trajectory.summary"
                style={{
                  borderRadius: tokens.radius.sm,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.bg,
                  padding: tokens.spacing.sm,
                  gap: 6,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Model")}
                  </Text>
                  <Text
                    style={{
                      flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis", textAlign: "right",
                      fontSize: tokens.typography.micro,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {modelLabel}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <Badge variant="secondary">
                    {traj.usage ? `${formatTokenCount(traj.usage.totalTokens)} tok` : tr("Usage —")}
                  </Badge>
                  <Badge variant="outline">
                    {formatSafeRate(traj.usage?.tokensPerSecond)}
                  </Badge>
                  <Badge variant="outline">
                    {formatDurationMs(traj.durationMs) ?? "—"}
                  </Badge>
                  <Badge variant="outline">{tr("{0} steps", traj.steps.length)}</Badge>
                </View>
              </View>

              <Separator />

              {/* 步骤时间线 */}
              <ScrollArea style={{ flex: 1 }}>
                <View testID="chat.trajectory.steps" style={{ gap: tokens.spacing.xs }}>
                  {traj.steps.map((step) => {
                    const meta = stepMeta(step.role);
                    const duration = formatDurationMs(step.durationMs ?? undefined);

                    return (
                      <View
                        testID={`chat.trajectory.step.${step.id}`}
                        style={{
                          borderRadius: tokens.radius.sm,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.bg,
                          padding: tokens.spacing.xs,
                          gap: 4,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 4,
                            flexWrap: "wrap",
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                            <Icon icon={meta.icon} size={12} class={iconClassFor(scheme, "muted")} />
                            <Badge variant={meta.variant}>{meta.label}</Badge>
                            {step.tool ? <Badge variant="outline">{step.tool}</Badge> : null}
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                            {step.status ? <Badge variant="secondary">{step.status === "completed" ? tr("Completed") : statusText(step.status)}</Badge> : null}
                            {duration ? (
                              <Text
                                style={{ fontSize: tokens.typography.micro, color: palette.muted }}
                              >
                                {duration}
                              </Text>
                            ) : null}
                          </View>
                        </View>

                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            lineHeight: 17,
                            color: step.role === "reasoning" ? palette.muted : palette.text,
                          }}
                        >
                          {step.text || "—"}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </ScrollArea>

              <Separator />

              {/* 上传状态记录 */}
              <View testID="chat.trajectory.uploads" style={{ gap: 6 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {tr("Upload status")}
                  </Text>
                  <Badge variant="outline">{String(matchingRecords.length)}</Badge>
                </View>

                {readState === "loading" ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Spinner size="xs" />
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("Reading trajectory upload records…")}
                    </Text>
                  </View>
                ) : readState === "failed" ? (
                  <View
                    testID="chat.trajectory.uploadError"
                    style={{
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: notice.border,
                      backgroundColor: notice.bg,
                      paddingLeft: tokens.spacing.xs,
                      paddingRight: tokens.spacing.xs,
                      paddingTop: 4,
                      paddingBottom: 4,
                    }}
                  >
                    <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                      {tr("Could not load trajectory upload status.")}
                    </Text>
                  </View>
                ) : matchingRecords.length === 0 ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("No trajectory upload records for this turn.")}
                  </Text>
                ) : (
                  <View style={{ gap: 4 }}>
                    {matchingRecords.map((rec) => (
                      <View
                        testID={`chat.trajectory.record.${rec.id}`}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          borderRadius: tokens.radius.sm,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.bg,
                          paddingLeft: tokens.spacing.xs,
                          paddingRight: tokens.spacing.xs,
                          paddingTop: 4,
                          paddingBottom: 4,
                        }}
                      >
                        <Text
                          style={{
                            flex: 1,
                            fontSize: tokens.typography.micro,
                            color: palette.text,
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {rec.id}
                        </Text>
                        <Badge
                          variant={
                            rec.status === "uploaded"
                              ? "success"
                              : rec.status === "failed"
                                ? "destructive"
                                : "secondary"
                          }
                        >
                          {rec.status}
                        </Badge>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            </CardContent>
          </Card>
        );
      }}
    </View>
  );
}
