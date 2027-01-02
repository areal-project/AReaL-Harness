import { tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { FileText, Layers, Pencil, RefreshCw, Send, X } from "nsh-icon-lucide";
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
import type { TimelineItem } from "./types";

type RetainedBadge = {
  key: string;
  kind: "attachment" | "mcp";
  label: string;
};

/** 从原始用户消息中提取编辑时自动保留的附件与 MCP 上下文徽章。 */
export function retainedEditBadges(item?: TimelineItem): RetainedBadge[] {
  const badges: RetainedBadge[] = [];
  let mcpCount = 0;
  let attachmentIndex = 0;
  for (const part of item?.content ?? []) {
    if (typeof part === "string") continue;
    if (part.type === "text") {
      if ("mcpContent" in part && part.mcpContent) {
        mcpCount += 1;
        badges.push({
          key: `mcp:${mcpCount}`,
          kind: "mcp",
          label: `MCP #${mcpCount}`,
        });
      }
      continue;
    }
    attachmentIndex += 1;
    const label = part.name?.trim() || (part.type === "image" ? tr("Image {0}", attachmentIndex) : tr("Attachment {0}", attachmentIndex));
    badges.push({
      key: `att:${attachmentIndex}:${label}`,
      kind: "attachment",
      label,
    });
  }
  return badges;
}

export type UserPromptEditTriggerProps = {
  itemId: string;
  disabled: () => boolean;
  onBeginEdit: () => void;
};

/** 用户消息行内编辑入口按钮（严格消费 `snapshot.editDisabled`）。 */
export function UserPromptEditTrigger(props: UserPromptEditTriggerProps) {
  return (
    <View>
      {() => {
        const scheme = colorScheme();
        const isDisabled = props.disabled();
        return (
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            testID={`chat.edit.trigger.${props.itemId}`}
            accessibilityLabel={tr("Edit message")}
            tooltip={<Tooltip>{isDisabled ? tr("Editing unavailable right now") : tr("Edit message")}</Tooltip>}
            disabled={isDisabled}
            onPress={props.onBeginEdit}
          >
            <Icon icon={Pencil} size={13} class={iconClassFor(scheme, "muted")} />
          </Button>
        );
      }}
    </View>
  );
}

export type UserPromptEditPanelProps = {
  item?: TimelineItem;
  snapshot: () => AdvancedSnapshot;
  onChange: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  onCheckStatus: () => void;
};

/**
 * 行内用户消息编辑面板（100% 哑 UI）：
 * - 草稿、写锁、乐观文本与 UNKNOWN 核对全部由 `createAdvancedChat` 提供；
 * - 处于 UNKNOWN 时仅提供“检查状态”按钮调用 `check("editMessage")`，严禁静默或重复提交。
 */
export function UserPromptEditPanel(props: UserPromptEditPanelProps) {
  return (
    <View style={{ width: "100%" }}>
      {() => {
        const snap = props.snapshot();
        const edit = snap.edit;
        const op = snap.operations.find((entry) => entry.lane === "editMessage");
        if (!edit && (!op || op.state === "settled")) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const isPending = op?.state === "pending";
        const isUnknown = op?.state === "unknown";
        const isLocked = isPending || isUnknown;
        const wasRejected = op?.state === "settled" && Boolean(edit);
        const currentText = snap.optimisticText ?? edit?.text ?? "";
        const badges = retainedEditBadges(props.item);
        const submitDisabled = snap.editDisabled || isLocked || (!currentText.trim() && badges.length === 0);

        return (
          <Card
            testID="chat.edit.panel"
            style={{
              width: "100%",
              backgroundColor: palette.surfaceElevated,
              borderColor: isUnknown ? notice.border : palette.borderStrong,
              borderWidth: 1,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.sm }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Icon icon={Pencil} size={13} class={iconClassFor(scheme, "muted")} />
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {tr("Edit message")}
                  </Text>
                </View>
                {isPending ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Spinner size="xs" />
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("Submitting edit…")}
                    </Text>
                  </View>
                ) : isUnknown ? (
                  <Badge variant="warning" testID="chat.edit.unknownBadge">
                    {tr("Status unconfirmed")}
                  </Badge>
                ) : null}
              </View>

              {badges.length > 0 ? (
                <View
                  testID="chat.edit.retainedBadges"
                  style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}
                >
                  {badges.map((badge) => (
                    <Badge
                      variant={badge.kind === "mcp" ? "info" : "secondary"}
                      testID={`chat.edit.badge.${badge.key}`}
                    >
                      <Icon
                        icon={badge.kind === "mcp" ? Layers : FileText}
                        size={11}
                        class={iconClassFor(scheme, "muted")}
                      />
                      {badge.label}
                    </Badge>
                  ))}
                </View>
              ) : null}

              <Textarea
                testID="chat.edit.input"
                accessibilityLabel={tr("Edit user message")}
                placeholder={tr("Update your message…")}
                value={currentText}
                disabled={isLocked}
                onChange={(event) => props.onChange(event.value)}
                style={{
                  minHeight: 72,
                  backgroundColor: palette.bg,
                  borderColor: palette.borderStrong,
                }}
              />

              {isUnknown ? (
                <Alert variant="warning" icon="triangle-alert" testID="chat.edit.unknownBanner">
                  <AlertTitle>{tr("Edit submission unconfirmed")}</AlertTitle>
                  <AlertDescription>
                    {tr("Your updated message is preserved and was not sent again. Check the original request status before making further edits.")}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="chat.edit.checkStatus"
                      onPress={props.onCheckStatus}
                    >
                      <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                      {tr("Check status")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {wasRejected ? (
                <View
                  testID="chat.edit.rejectedNotice"
                  role="status"
                  style={{
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: notice.border,
                    backgroundColor: notice.bg,
                    paddingLeft: tokens.spacing.sm,
                    paddingRight: tokens.spacing.sm,
                    paddingTop: 6,
                    paddingBottom: 6,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                    {tr("Previous edit was not accepted. Your draft is preserved—review and save again.")}
                  </Text>
                </View>
              ) : null}

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.sm,
                  flexWrap: "wrap",
                }}
              >
                <Text
                  style={{
                    flex: 1,
                    fontSize: tokens.typography.micro,
                    color: palette.muted,
                  }}
                >
                  {tr("Saving branches from this prompt and preserves retained attachments and MCP items.")}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Button
                    variant="outline"
                    size="xs"
                    testID="chat.edit.cancel"
                    disabled={isLocked}
                    onPress={props.onCancel}
                  >
                    <Icon icon={X} size={12} class={iconClassFor(scheme, "muted")} />
                    {tr("Cancel")}
                  </Button>
                  <Button
                    variant="default"
                    size="xs"
                    testID="chat.edit.submit"
                    disabled={submitDisabled}
                    onPress={props.onSubmit}
                  >
                    {isPending ? (
                      <Spinner size="xs" />
                    ) : (
                      <Icon icon={Send} size={12} class={iconClassFor(scheme, "inverted")} />
                    )}
                    {tr("Save")}
                  </Button>
                </View>
              </View>
            </CardContent>
          </Card>
        );
      }}
    </View>
  );
}
