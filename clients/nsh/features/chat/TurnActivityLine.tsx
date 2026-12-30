import { interruptionLabel, statusText, tr } from "../../shared/i18n";
import { Scroll, Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import {
  ChevronDown,
  ChevronRight,
  Minimize2,
  RotateCcw,
  TriangleAlert,
} from "nsh-icon-lucide";
import { Alert, AlertAction, AlertDescription, AlertTitle, Badge, Button, Spinner } from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { formatDurationMs, type KeyedStore } from "./chatFormat";
import { turnActivity, turnFailure } from "./projection";
import type { TimelineTurn } from "./types";

export type TurnActivityLineProps = {
  rowKey: string;
  turn?: TimelineTurn;
  failureOverride?: ReturnType<typeof turnFailure>;
  expandedFailures: KeyedStore<boolean>;
};

/**
 * 轮次活动与终态失败行：
 * - 接入 Stage A `turnActivity(turn)` 与 `turnFailure(turn)`；
 * - 展示 `retry` / `retries`、`compactions` / `liveCompaction`；
 * - 失败态支持展开 `failure(summary / code / detail / raw)`，保留可访问性标签与零静默隐藏。
 */
export function TurnActivityLine(props: TurnActivityLineProps) {
  return (
    <View testID={`turn.activity.${props.rowKey}`} style={{ width: "100%", gap: 6 }}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const activity = props.turn ? turnActivity(props.turn) : undefined;
        const failure = props.failureOverride ?? activity?.failure;
        const failureExpanded = Boolean(props.expandedFailures.get(props.rowKey));

        const hasLiveRow = Boolean(
          activity?.status === "inProgress" || activity?.liveCompaction || activity?.retry,
        );
        const hasMetaBadges = Boolean(
          (activity?.retries.length ?? 0) > 0 ||
            (activity?.compactions.length ?? 0) > 0 ||
            activity?.interruption,
        );

        return (
          <>
            {/* 实时执行 / 压缩 / 重试状态行 */}
            {hasLiveRow && activity ? (
              <View
                role="status"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                  paddingLeft: tokens.spacing.xs,
                  paddingRight: tokens.spacing.xs,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
              >
                {activity.liveCompaction ? (
                  <>
                    <Spinner size="xs" />
                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                      {tr("Compacting conversation context…")}
                    </Text>
                  </>
                ) : activity.retry ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: notice.border,
                      backgroundColor: notice.bg,
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 4,
                      paddingBottom: 4,
                    }}
                  >
                    <Icon icon={RotateCcw} size={12} class={iconClassFor(scheme, "muted")} />
                    <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                      {tr("Retrying (attempt {0}{1}){2}", activity.retry.attempt, activity.retry.backoffMs
                          ? ` · ${formatDurationMs(activity.retry.backoffMs)}`
                          : "", activity.retry.message ? ` · ${activity.retry.message}` : "")}
                    </Text>
                  </View>
                ) : (
                  <>
                    <Spinner size="xs" />
                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                      {tr("Working…")}
                    </Text>
                  </>
                )}
              </View>
            ) : null}

            {/* 轮次元信息条（retries / compactions / interruption） */}
            {hasMetaBadges && activity ? (
              <View
                testID={`turn.meta.${props.turn?.id ?? props.rowKey}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                }}
              >
                {activity.retries.map((entry) => (
                  <Badge
                    variant={
                      entry.state === "recovered"
                        ? "secondary"
                        : entry.state === "exhausted"
                          ? "destructive"
                          : "warning"
                    }
                  >
                    {tr("Retry {0} ({1}{2})", statusText(entry.state), entry.attempts, entry.backoffMs ? ` · ${formatDurationMs(entry.backoffMs)}` : "")}
                  </Badge>
                ))}

                {activity.compactions.length > 0 ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Icon icon={Minimize2} size={12} class={iconClassFor(scheme, "muted")} />
                    <Badge variant="outline">
                      {activity.compactions.length === 1
                        ? tr("1 compaction")
                        : tr("{0} compactions", activity.compactions.length)}
                    </Badge>
                  </View>
                ) : null}

                {activity.interruption ? (
                  <Badge variant="outline">{tr("Interrupted · {0}", interruptionLabel(activity.interruption))}</Badge>
                ) : null}

              </View>
            ) : null}

            {/* 可展开终态失败卡片（summary / code / detail / raw） */}
            {failure ? (
              <View style={{ gap: 6 }}>
                <Alert variant="destructive" testID={`turn.failure.${props.turn?.id ?? props.rowKey}`}>
                  <AlertTitle>
                    {failure.code ? tr("Turn failed · {0}", statusText(failure.code)) : tr("Turn failed")}
                  </AlertTitle>
                  <AlertDescription>
                    {statusText([
                      failure.summary !== "Turn failed" ? failure.summary : "",
                      failure.detail ?? "",
                    ]
                      .filter(Boolean)
                      .join("\n") || failure.summary)}
                  </AlertDescription>
                  {failure.detail || failure.raw ? (
                    <AlertAction>
                      <Button
                        variant="outline"
                        size="xs"
                        expandable
                        expanded={failureExpanded}
                        testID={`turn.failure.toggle.${props.turn?.id ?? props.rowKey}`}
                        onPress={() => props.expandedFailures.set(props.rowKey, !failureExpanded)}
                      >
                        <Icon
                          icon={failureExpanded ? ChevronDown : ChevronRight}
                          size={12}
                          class={iconClassFor(scheme, "default")}
                        />
                        {failureExpanded ? tr("Hide details") : tr("Details")}
                      </Button>
                    </AlertAction>
                  ) : null}
                </Alert>

                {failureExpanded ? (
                  <View
                    testID={`turn.failure.details.${props.turn?.id ?? props.rowKey}`}
                    style={{
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: palette.borderStrong,
                      backgroundColor: palette.surface,
                      padding: tokens.spacing.sm,
                      gap: 6,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Icon icon={TriangleAlert} size={13} class={iconClassFor(scheme, "muted")} />
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.text }}>
                        {tr("Failure diagnostics")}
                      </Text>
                      {failure.code ? <Badge variant="destructive">{statusText(failure.code)}</Badge> : null}
                    </View>
                    {failure.detail ? (
                      <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>
                        {statusText(failure.detail)}
                      </Text>
                    ) : null}
                    {failure.raw ? (
                      <Scroll style={{ maxHeight: 160 }}>
                        <View
                          style={{
                            borderRadius: tokens.radius.sm,
                            borderWidth: 1,
                            borderColor: palette.border,
                            backgroundColor: palette.surfaceElevated,
                            padding: tokens.spacing.xs,
                          }}
                        >
                          <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                            {statusText(JSON.stringify(failure.raw, null, 2))}
                          </Text>
                        </View>
                      </Scroll>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        );
      }}
    </View>
  );
}
