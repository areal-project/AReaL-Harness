import { tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Check, RefreshCw, Send, ThumbsDown, ThumbsUp } from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Spinner,
  Textarea,
  Tooltip,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";
import type { FeedbackTarget, Rating } from "./advancedRpc";

const MAX_FEEDBACK_REASON_BYTES = 32768;

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function feedbackUnavailableReason(
  availability: AdvancedSnapshot["availability"],
  readState?: "loading" | "failed",
): string | undefined {
  if (readState === "loading") return tr("Checking feedback availability…");
  if (readState === "failed" || !availability) return tr("Feedback availability could not be checked.");
  if (!availability.enabled) return tr("Feedback is disabled for this workspace.");
  if (!availability.connected) return tr("Feedback service is offline.");
  if (!availability.opted_in) return tr("Enable feedback opt-in in Settings to rate replies.");
  return undefined;
}

export type UserFeedbackBarProps = {
  target: FeedbackTarget;
  inherited?: boolean;
  quiet?: boolean;
  snapshot: () => AdvancedSnapshot;
  onRate: (target: FeedbackTarget, rating: Rating) => void;
  onReasonChange: (target: FeedbackTarget, reason: string) => void;
  onSubmit: (target: FeedbackTarget) => void;
  onCheckStatus: () => void;
  onRetryAvailability?: () => void;
};

/**
 * 单轮助手回复反馈条（点赞 / 点踩 / 理由输入 / 提交 / UNKNOWN 核对）：
 * - 继承轮次严禁渲染；
 * - 未启用、离线或未 opt-in 时优雅降级展示只读原因；
 * - 全部状态与 UNKNOWN 写锁 100% 委托给 `createAdvancedChat`。
 */
export function UserFeedbackBar(props: UserFeedbackBarProps) {
  return (
    <View style={{ gap: 6, flexShrink: 1, minWidth: 0 }}>
      {() => {
        if (props.inherited) return null;

        const snap = props.snapshot();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);

        const entry = snap.feedback.find(
          (item) => item.turnId === props.target.turnId && item.itemId === props.target.itemId,
        );
        const op = snap.operations.find((item) => item.lane === "feedback");
        const isPending = op?.state === "pending";
        const isUnknown = op?.state === "unknown" || Boolean(entry?.draft?.submissionUnknown);
        const isLocked = isPending || isUnknown;
        const isSubmitted = entry?.draft?.state === "submitted" && !entry.draft.submissionUnknown;

        if (!snap.availability?.enabled && (props.quiet || !snap.reads.availability && !snap.availability) && !entry?.draft && !isLocked) return null;
        const unavailable = feedbackUnavailableReason(snap.availability, snap.reads.availability);
        const canInteract = !unavailable && !isLocked && !isSubmitted;
        const selectedRating = entry?.rating;
        const showDraftPanel = Boolean(
          entry?.draft && entry.draft.state === "draft" && !entry.draft.closed,
        );
        const reasonBytes = utf8Length(entry?.reason ?? "");
        const overLimit = reasonBytes > MAX_FEEDBACK_REASON_BYTES;

        return (
          <View testID={`chat.feedback.root.${props.target.itemId}`}
            style={{ gap: 6, flexShrink: 1, minWidth: 0, maxWidth: "100%", flexWrap: "wrap" }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                minWidth: 0,
                maxWidth: "100%",
                gap: 4,
              }}
            >
              <Button
                variant={selectedRating === "up" ? "secondary" : "ghost"}
                size="xs"
                iconOnly
                testID={`chat.feedback.up.${props.target.itemId}`}
                accessibilityLabel={tr("Helpful response")}
                accessibilityState={{ pressed: selectedRating === "up" }}
                tooltip={<Tooltip>{unavailable ?? tr("Mark response helpful")}</Tooltip>}
                disabled={!canInteract}
                onPress={() => props.onRate(props.target, "up")}
              >
                <Icon icon={ThumbsUp} size={13} class={iconClassFor(scheme, "muted")} />
              </Button>

              <Button
                variant={selectedRating === "down" ? "secondary" : "ghost"}
                size="xs"
                iconOnly
                testID={`chat.feedback.down.${props.target.itemId}`}
                accessibilityLabel={tr("Unhelpful response")}
                accessibilityState={{ pressed: selectedRating === "down" }}
                tooltip={<Tooltip>{unavailable ?? tr("Mark response unhelpful")}</Tooltip>}
                disabled={!canInteract}
                onPress={() => props.onRate(props.target, "down")}
              >
                <Icon icon={ThumbsDown} size={13} class={iconClassFor(scheme, "muted")} />
              </Button>

              {isSubmitted ? (
                <Badge variant="success" testID={`chat.feedback.submitted.${props.target.itemId}`}>
                  <Icon icon={Check} size={11} class={iconClassFor(scheme, "muted")} />
                  {selectedRating === "down" ? tr("Feedback sent (down)") : tr("Feedback sent (up)")}
                </Badge>
              ) : isPending ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Spinner size="xs" />
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Saving…")}
                  </Text>
                </View>
              ) : unavailable ? (
                <View
                  testID={`chat.feedback.unavailable.${props.target.itemId}`}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4,
                    flexShrink: 1, minWidth: 0, maxWidth: "100%", flexWrap: "wrap" }}
                >
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted, flexShrink: 1, maxWidth: "100%" }}>
                    {unavailable}
                  </Text>
                  {snap.reads.availability === "failed" && props.onRetryAvailability ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      testID={`chat.feedback.retryAvailability.${props.target.itemId}`}
                      onPress={props.onRetryAvailability}
                    >
                      {tr("Retry")}
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </View>

            {showDraftPanel && entry ? (
              <Card
                testID={`chat.feedback.panel.${props.target.itemId}`}
                style={{
                  maxWidth: 420,
                  backgroundColor: palette.surfaceElevated,
                  borderColor: palette.borderStrong,
                  borderWidth: 1,
                  borderRadius: tokens.radius.md,
                }}
              >
                <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        fontWeight: "600",
                        color: palette.text,
                      }}
                    >
                      {entry.rating === "down"
                        ? tr("What went wrong with this reply?")
                        : tr("What worked well? (optional)")}
                    </Text>
                    <Badge variant="outline">
                      {entry.rating === "down" ? tr("Thumbs down") : tr("Thumbs up")}
                    </Badge>
                  </View>

                  <Textarea
                    testID={`chat.feedback.reason.${props.target.itemId}`}
                    accessibilityLabel={tr("Feedback reason")}
                    placeholder={tr("Add optional details…")}
                    value={entry.reason}
                    disabled={isLocked}
                    invalid={overLimit}
                    onChange={(event) => props.onReasonChange(props.target, event.value)}
                    style={{
                      minHeight: 56,
                      backgroundColor: palette.bg,
                      borderColor: overLimit ? notice.border : palette.borderStrong,
                    }}
                  />

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: tokens.spacing.xs,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        color: overLimit ? notice.text : palette.muted,
                      }}
                    >
                      {overLimit
                        ? tr("Reason exceeds 32 KiB limit ({0} bytes)", reasonBytes)
                        : tr("Draft saved · Switch rating or submit")}
                    </Text>
                    <Button
                      variant="default"
                      size="xs"
                      testID={`chat.feedback.submit.${props.target.itemId}`}
                      disabled={isLocked || overLimit}
                      onPress={() => props.onSubmit(props.target)}
                    >
                      {isPending ? (
                        <Spinner size="xs" />
                      ) : (
                        <Icon icon={Send} size={11} class={iconClassFor(scheme, "inverted")} />
                      )}
                      {tr("Submit")}
                    </Button>
                  </View>
                </CardContent>
              </Card>
            ) : null}

            {isUnknown ? (
              <Alert
                variant="warning"
                icon="triangle-alert"
                testID={`chat.feedback.unknownBanner.${props.target.itemId}`}
              >
                <AlertTitle>{tr("Feedback submission unconfirmed")}</AlertTitle>
                <AlertDescription>
                  {tr("The original feedback request is awaiting confirmation and was not resent.")}
                </AlertDescription>
                <AlertAction>
                  <Button
                    variant="outline"
                    size="xs"
                    testID={`chat.feedback.checkStatus.${props.target.itemId}`}
                    onPress={props.onCheckStatus}
                  >
                    <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                    {tr("Check status")}
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}
