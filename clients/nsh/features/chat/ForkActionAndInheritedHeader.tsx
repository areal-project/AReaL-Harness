import { displayThreadTitle, statusText, tr } from "../../shared/i18n";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import { Text, View, colorScheme, signal } from "nsh";
import {
  TextView,
  type TextViewCodeBlock,
  type TextViewDocument,
  type TextViewProps,
} from "nsh/base";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, GitBranch, GitFork, History, RefreshCw } from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Separator,
  Spinner,
  Tooltip,
} from "nsh-longbridge";
import { iconClassFor, markdownViewStyles } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { AdvancedSnapshot } from "./advancedController";
import { promptText, type ChatTurn } from "./advancedProjection";

export type ForkActionButtonProps = {
  turnId: string;
  inherited?: boolean;
  snapshot: () => AdvancedSnapshot;
  onFork: (turnId: string) => void;
};

/**
 * 单轮分叉入口按钮：
 * - 继承轮次严禁展示分叉按钮；
 * - 仅在 `snapshot.forkable` 包含该轮次且无在途/未知分叉写锁时可触发。
 */
export function ForkActionButton(props: ForkActionButtonProps) {
  return (
    <View>
      {() => {
        if (props.inherited) return null;
        const snap = props.snapshot();
        const op = snap.operations.find((entry) => entry.lane === "fork");
        const isPending = op?.state === "pending";
        const isUnknown = op?.state === "unknown";
        const canFork = snap.forkable.includes(props.turnId);
        if (!canFork && !isPending && !isUnknown) return null;
        const scheme = colorScheme();
        return (
          <Button
            variant="ghost"
            size="xs"
            testID={`chat.fork.trigger.${props.turnId}`}
            accessibilityLabel={tr("Fork from this turn")}
            tooltip={
              <Tooltip>
                {isUnknown
                  ? tr("Confirm previous fork status first")
                  : isPending
                    ? tr("Forking conversation…")
                    : tr("Fork conversation from this turn")}
              </Tooltip>
            }
            disabled={!canFork || isPending || isUnknown}
            onPress={() => props.onFork(props.turnId)}
          >
            {isPending ? (
              <Spinner size="xs" />
            ) : (
              <Icon icon={GitFork} size={13} class={iconClassFor(scheme, "muted")} />
            )}
            {tr("Fork")}
          </Button>
        );
      }}
    </View>
  );
}

export type ForkUnknownNoticeProps = {
  snapshot: () => AdvancedSnapshot;
  onCheckStatus: () => void;
};

/** 分叉写操作处于 UNKNOWN 时的核对横幅（只核对原 requestId，禁止重发）。 */
export function ForkUnknownNotice(props: ForkUnknownNoticeProps) {
  return (
    <View style={{ width: "100%" }}>
      {() => {
        const op = props.snapshot().operations.find(
          (entry) => entry.lane === "fork" && entry.state === "unknown",
        );
        if (!op) return null;
        const scheme = colorScheme();
        return (
          <Alert variant="warning" icon="triangle-alert" testID="chat.fork.unknownBanner">
            <AlertTitle>{tr("Fork status unconfirmed")}</AlertTitle>
            <AlertDescription>
              {tr("The previous fork request did not return a confirmation. Check its receipt before forking again to avoid creating duplicate threads.")}
            </AlertDescription>
            <AlertAction>
              <Button
                variant="outline"
                size="xs"
                testID="chat.fork.checkStatus"
                onPress={props.onCheckStatus}
              >
                <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                {tr("Check status")}
              </Button>
            </AlertAction>
          </Alert>
        );
      }}
    </View>
  );
}

export type ForkErrorNoticeProps = {
  snapshot: () => AdvancedSnapshot;
  onDismiss: () => void;
};

/** 分叉请求被 Host 明确拒绝且未发生变更时展示的可关闭错误提示。 */
export function ForkErrorNotice(props: ForkErrorNoticeProps) {
  return (
    <View class="w-full">
      {() => {
        const snap = props.snapshot();
        const isUnknown = snap.operations.some(
          (entry) => entry.lane === "fork" && entry.state === "unknown",
        );
        if (isUnknown || !snap.forkError) return null;
        return (
          <Alert variant="destructive" testID="chat.fork.errorBanner">
            <AlertTitle>{tr("Could not fork conversation")}</AlertTitle>
            <AlertDescription>{statusText(snap.forkError)}</AlertDescription>
            <AlertAction>
              <Button
                variant="ghost"
                size="xs"
                testID="chat.fork.dismissError"
                onPress={props.onDismiss}
              >
                {tr("Dismiss")}
              </Button>
            </AlertAction>
          </Alert>
        );
      }}
    </View>
  );
}

export type InheritedTurnsHeaderProps = {
  turns: () => readonly ChatTurn[];
  readState?: () => "loading" | "failed" | undefined;
  defaultExpanded?: boolean;
  sourceTitle?: () => string | undefined;
  onRetry?: () => void;
  onLinkPress?: (url: string) => void;
  renderImage?: TextViewProps["renderImage"];
  renderCodeBlock?: (block: TextViewCodeBlock, key: string) => ReturnType<typeof View>;
};

const OPAQUE_HEX_ID_PATTERN = /^[a-f0-9]{8,}(?:-[a-f0-9]+)*$/i;

function resolveInheritedOriginLabel(
  turns: readonly ChatTurn[],
  explicitTitle?: string,
): string | null {
  const cleanedExplicit = explicitTitle?.replace(/\s+/g, " ").trim();
  if (cleanedExplicit) return cleanedExplicit;
  for (const turn of turns) {
    const userItem = turn.items.find((item) => item.type === "userMessage");
    const firstPrompt = promptText(userItem).replace(/\s+/g, " ").trim();
    if (firstPrompt) return firstPrompt;
  }
  const sourceId = [...turns]
    .reverse()
    .find((turn) => turn.inheritedFrom?.trim())
    ?.inheritedFrom?.trim();
  if (!sourceId) return null;
  if (OPAQUE_HEX_ID_PATTERN.test(sourceId)) return tr("Parent");
  return sourceId;
}

/**
 * 分叉子会话顶部冻结继承轮次前缀：
 * - 置顶展示来源会话的冻结快照，可折叠/展开；
 * - 复用与主对话一致的 Markdown 渲染与链接回调，清晰标注 Read-only 来源并禁止编辑、反馈与分叉。
 */
export function InheritedTurnsHeader(props: InheritedTurnsHeaderProps) {
  const expanded = signal(Boolean(props.defaultExpanded));
  const markdownCache = new Map<string, { text: string; doc: TextViewDocument }>();
  const markdownDocumentFor = (key: string, text: string): TextViewDocument => {
    const cached = markdownCache.get(key);
    if (cached && cached.text === text) return cached.doc;
    const doc = new MarkdownDocument().update(text);
    markdownCache.set(key, { text, doc });
    if (markdownCache.size > 128) {
      const oldest = markdownCache.keys().next();
      if (!oldest.done) markdownCache.delete(oldest.value);
    }
    return doc;
  };

  return (
    <View style={{ width: "100%" }}>
      {() => {
        const turns = props.turns();
        const readState = props.readState?.();
        if (!turns.length && !readState) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const originLabel = resolveInheritedOriginLabel(turns, props.sourceTitle?.());
        const isExpanded = expanded();

        return (
          <View
            testID="chat.inherited.header"
            style={{
              width: "100%",
              gap: tokens.spacing.sm,
              marginBottom: tokens.spacing.md,
            }}
          >
            {readState === "loading" ? (
              <Card
                testID="chat.inherited.loading"
                style={{
                  backgroundColor: palette.surface,
                  borderColor: palette.border,
                  borderWidth: 1,
                  borderRadius: tokens.radius.md,
                }}
              >
                <CardContent
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: tokens.spacing.sm,
                    padding: tokens.spacing.sm,
                  }}
                >
                  <Spinner size="xs" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                    {tr("Loading inherited conversation history…")}
                  </Text>
                </CardContent>
              </Card>
            ) : readState === "failed" ? (
              <Alert variant="warning" icon="triangle-alert" testID="chat.inherited.error">
                <AlertTitle>{tr("Could not load inherited history")}</AlertTitle>
                <AlertDescription>
                  {tr("The frozen prefix from the parent thread is temporarily unavailable.")}
                </AlertDescription>
                {props.onRetry ? (
                  <AlertAction>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="chat.inherited.retry"
                      onPress={props.onRetry}
                    >
                      {tr("Retry")}
                    </Button>
                  </AlertAction>
                ) : null}
              </Alert>
            ) : (
              <Card
                style={{
                  backgroundColor: palette.surface,
                  borderColor: palette.border,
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
                      flexWrap: "wrap",
                    }}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      testID="chat.inherited.toggle"
                      accessibilityLabel={
                        isExpanded ? tr("Collapse inherited turns") : tr("Expand inherited turns")
                      }
                      accessibilityState={{ expanded: isExpanded }}
                      onPress={() => expanded.set(!isExpanded)}
                    >
                      <Icon
                        icon={isExpanded ? ChevronDown : ChevronRight}
                        size={14}
                        class={iconClassFor(scheme, "muted")}
                      />
                      <Icon icon={History} size={13} class={iconClassFor(scheme, "muted")} />
                      {tr("Inherited history ({0} {1})", turns.length, turns.length === 1 ? tr("turn") : tr("turns"))}
                    </Button>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {originLabel ? (
                        <Badge
                          variant="outline"
                          testID="chat.inherited.source"
                          class="max-w-[220px]"
                          labelClass="truncate"
                        >
                          <Icon icon={GitBranch} size={11} class={iconClassFor(scheme, "muted")} />
                          {tr("From {0}", displayThreadTitle(originLabel))}
                        </Badge>
                      ) : null}
                      <Badge variant="secondary" testID="chat.inherited.readonlyBadge">
                        {tr("Read-only")}
                      </Badge>
                    </View>
                  </View>

                  {isExpanded ? (
                    <View
                      testID="chat.inherited.body"
                      style={{
                        gap: tokens.spacing.sm,
                        paddingTop: tokens.spacing.xs,
                      }}
                    >
                      {turns.map((turn, index) => {
                        const userItem = turn.items.find((item) => item.type === "userMessage");
                        const assistantItems = turn.items.filter(
                          (item) => item.type === "agentMessage" && item.text.trim().length > 0,
                        );
                        const toolCount = turn.items.filter(
                          (item) => item.type === "dynamicToolCall",
                        ).length;
                        const userText = promptText(userItem);

                        return (
                          <View
                            testID={`chat.inherited.turn.${turn.id}`}
                            role="group"
                            accessibilityLabel={tr("Inherited turn {0} (read-only)", index + 1)}
                            style={{
                              borderRadius: tokens.radius.sm,
                              borderWidth: 1,
                              borderColor: palette.border,
                              backgroundColor: palette.bg,
                              padding: tokens.spacing.sm,
                              gap: 6,
                              opacity: 0.9,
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
                              <Text
                                style={{
                                  fontSize: tokens.typography.micro,
                                  fontWeight: "600",
                                  color: palette.muted,
                                }}
                              >
                                {tr("Inherited turn #{0}", index + 1)}
                              </Text>
                              <Badge variant="outline">{tr("Frozen · Read-only")}</Badge>
                            </View>

                            {userText ? (
                              <View
                                style={{
                                  alignSelf: "flex-end",
                                  maxWidth: "85%",
                                  borderRadius: tokens.radius.md,
                                  borderWidth: tokens.border.standard,
                                  borderColor: palette.userBorder,
                                  backgroundColor: palette.userBubble,
                                  paddingLeft: tokens.spacing.sm,
                                  paddingRight: tokens.spacing.sm,
                                  paddingTop: 6,
                                  paddingBottom: 6,
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: tokens.typography.meta,
                                    color: palette.text,
                                  }}
                                >
                                  {userText}
                                </Text>
                              </View>
                            ) : null}

                            {toolCount > 0 ? (
                              <Text
                                style={{
                                  fontSize: tokens.typography.micro,
                                  color: palette.muted,
                                }}
                              >
                                {tr("{0} tool {1} recorded in frozen snapshot", toolCount, toolCount === 1 ? tr("call") : tr("calls"))}
                              </Text>
                            ) : null}

                            {assistantItems.map((msg, msgIndex) => {
                              const docKey = `${turn.id}/${msg.id ?? msgIndex}`;
                              let blockIndex = 0;
                              return (
                                <TextView
                                  testID={`chat.inherited.markdown.${turn.id}.${msgIndex}`}
                                  document={markdownDocumentFor(docKey, msg.text)}
                                  selectable
                                  class="w-full"
                                  styles={markdownViewStyles(scheme)}
                                  links="report"
                                  renderImage={props.renderImage}
                                  renderCodeBlock={
                                    props.renderCodeBlock
                                      ? (block) =>
                                          props.renderCodeBlock!(
                                            block,
                                            JSON.stringify([docKey, block.id ?? blockIndex++]),
                                          )
                                      : undefined
                                  }
                                  onLinkPress={
                                    props.onLinkPress
                                      ? (event) => props.onLinkPress!(event.url)
                                      : undefined
                                  }
                                />
                              );
                            })}
                          </View>
                        );
                      })}
                    </View>
                  ) : null}
                </CardContent>
              </Card>
            )}

            <View
              testID="chat.inherited.divider"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: tokens.spacing.sm,
              }}
            >
              <View style={{ flex: 1 }}>
                <Separator />
              </View>
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: palette.muted,
                }}
              >
                {tr("Forked thread starts below")}
              </Text>
              <View style={{ flex: 1 }}>
                <Separator />
              </View>
            </View>
          </View>
        );
      }}
    </View>
  );
}
