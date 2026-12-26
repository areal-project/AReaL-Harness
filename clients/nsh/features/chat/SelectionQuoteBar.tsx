import { statusText, tr } from "../../shared/i18n";
import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, CornerDownRight, MessageSquare, Quote, Trash2, X } from "nsh-icon-lucide";
import { Badge, Button, Card, CardContent, Tooltip } from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";

export function quoteLimitNoticeText(code: string | undefined): string | undefined {
  if (!code || code === "added") return undefined;
  if (code === "duplicate") return tr("This excerpt is already quoted in the composer.");
  if (code === "single") return tr("Single quote cannot exceed 8,000 characters.");
  if (code === "count") return tr("Up to 8 quotes can be attached to a message.");
  if (code === "total") return tr("Total quoted text cannot exceed 16,000 characters.");
  return undefined;
}

export type SelectionQuoteBarProps = {
  quote: () => AdvancedSnapshot["quote"];
  feedbackCode?: () => string | undefined;
  onAddReference: () => void;
  onAskInSide: () => void;
  onDismiss: () => void;
};

/**
 * 划词引用与旁聊追问轻量浮层：
 * - 展示当前选中摘录预览；
 * - 提供“引用到输入框”（接入 `addReference`）与“在旁聊追问”（接入 `takeQuote`）；
 * - 展示去重及 8000 / 8 / 16000 限额反馈。
 */
export function SelectionQuoteBar(props: SelectionQuoteBarProps) {
  return (
    <View style={{ width: "100%" }}>
      {() => {
        const quote = props.quote();
        const noticeText = quoteLimitNoticeText(props.feedbackCode?.());
        if (!quote && !noticeText) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);

        return (
          <View style={{ width: "100%", gap: 6 }}>
            {quote ? (
              <Card
                testID="chat.quote.bar"
                style={{
                  backgroundColor: palette.surfaceElevated,
                  borderColor: palette.borderStrong,
                  borderWidth: 1,
                  borderRadius: tokens.radius.md,
                }}
              >
                <CardContent
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: tokens.spacing.sm,
                    paddingLeft: tokens.spacing.sm,
                    paddingRight: tokens.spacing.xs,
                    paddingTop: 6,
                    paddingBottom: 6,
                  }}
                >
                  <View
                    style={{
                      flex: 1,
                      minWidth: 160,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Icon icon={Quote} size={13} class={iconClassFor(scheme, "muted")} />
                    <Text
                      testID="chat.quote.preview"
                      style={{
                        flex: 1,
                        fontSize: tokens.typography.meta,
                        color: palette.text,
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {quote.part.text}
                    </Text>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Button
                      variant="secondary"
                      size="xs"
                      testID="chat.quote.toComposer"
                      tooltip={<Tooltip>{tr("Attach excerpt to composer")}</Tooltip>}
                      onPress={props.onAddReference}
                    >
                      <Icon icon={CornerDownRight} size={12} class={iconClassFor(scheme, "default")} />
                      {tr("Quote to composer")}
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="chat.quote.toSide"
                      tooltip={<Tooltip>{tr("Ask follow-up in side chat")}</Tooltip>}
                      onPress={props.onAskInSide}
                    >
                      <Icon icon={MessageSquare} size={12} class={iconClassFor(scheme, "default")} />
                      {tr("Ask in side chat")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID="chat.quote.dismiss"
                      accessibilityLabel={tr("Dismiss selection quote")}
                      onPress={props.onDismiss}
                    >
                      <Icon icon={X} size={12} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </View>
                </CardContent>
              </Card>
            ) : null}

            {noticeText ? (
              <View
                testID="chat.quote.feedback"
                role="status"
                style={{
                  borderRadius: tokens.radius.sm,
                  borderWidth: 1,
                  borderColor: notice.border,
                  backgroundColor: notice.bg,
                  paddingLeft: tokens.spacing.sm,
                  paddingRight: tokens.spacing.sm,
                  paddingTop: 5,
                  paddingBottom: 5,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                  {noticeText}
                </Text>
              </View>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}

export type ComposerQuoteReferencesProps = {
  references: () => AdvancedSnapshot["references"];
  disabled?: () => boolean;
  defaultExpanded?: boolean;
  onRemove: (ids: readonly string[]) => void;
};

/** Composer 输入卡顶部已附带引用列表（对标 Electron ConversationSelectionReferences）。 */
export function ComposerQuoteReferences(props: ComposerQuoteReferencesProps) {
  const expanded = signal(Boolean(props.defaultExpanded));

  return (
    <View style={{ width: "100%" }}>
      {() => {
        const refs = props.references();
        if (!refs.length) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const isDisabled = Boolean(props.disabled?.());
        const isExpanded = expanded();
        const totalChars = refs.reduce((sum, item) => sum + item.text.length, 0);

        return (
          <View
            testID="chat.quote.references"
            style={{
              width: "100%",
              borderRadius: tokens.radius.sm,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surface,
              padding: tokens.spacing.xs,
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
              <Button
                variant="ghost"
                size="xs"
                testID="chat.quote.refSummary"
                accessibilityState={{ expanded: isExpanded }}
                onPress={() => expanded.set(!isExpanded)}
              >
                <Icon
                  icon={isExpanded ? ChevronDown : ChevronRight}
                  size={13}
                  class={iconClassFor(scheme, "muted")}
                />
                <Icon icon={Quote} size={12} class={iconClassFor(scheme, "muted")} />
                {tr("{0} {1} attached", refs.length, refs.length === 1 ? tr("quote") : tr("quotes"))}
                <Badge variant="outline">{`${totalChars}/16000`}</Badge>
              </Button>

              <Button
                variant="ghost"
                size="xs"
                testID="chat.quote.refClearAll"
                disabled={isDisabled}
                onPress={() => props.onRemove(refs.map((item) => item.id))}
              >
                {tr("Clear all")}
              </Button>
            </View>

            {isExpanded ? (
              <View style={{ gap: 4 }}>
                {refs.map((ref) => (
                  <View
                    testID={`chat.quote.refItem.${ref.id}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      borderRadius: tokens.radius.sm,
                      backgroundColor: palette.bg,
                      borderWidth: 1,
                      borderColor: palette.border,
                      paddingLeft: tokens.spacing.sm,
                      paddingRight: tokens.spacing.xs,
                      paddingTop: 5,
                      paddingBottom: 5,
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          color: palette.text,
                          numberOfLines: 2,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {ref.text}
                      </Text>
                      <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                        {`${ref.contentType ?? tr("excerpt")} · ${statusText(ref.sourceRowId)}`}
                      </Text>
                    </View>

                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID={`chat.quote.refRemove.${ref.id}`}
                      accessibilityLabel={tr("Remove quote")}
                      disabled={isDisabled}
                      onPress={() => props.onRemove([ref.id])}
                    >
                      <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}
