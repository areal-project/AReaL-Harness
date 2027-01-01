import { statusText, tr } from "../../shared/i18n";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import { Clipboard, Scroll, Text, View, cleanup, colorScheme, computed, effect, signal } from "nsh";
import {
  Button as BaseButton,
  Input,
  TextView,
  type TextViewCodeAction,
  type TextViewCodeActionEvent,
  type TextViewDocument,
} from "nsh/base";
import { Icon } from "nsh-icon";
import {
  ArrowUp,
  Check,
  Copy,
  MessageSquare,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  TriangleAlert,
  X,
} from "nsh-icon-lucide";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Tooltip,
} from "nsh-longbridge";
import type { FirstResponderKind } from "../../shared/focusGuard";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import {
  TITLE_BAR_HEIGHT,
  calmNoticeColors,
  composerSurfaceColors,
  iconClassFor,
  markdownViewStyles,
  navSelectedFill,
} from "../../ui-kit/design";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { CopyFeedbackController, type CopyFeedbackState } from "../chat/copy";
import { extractItemText } from "../chat/rows";
import { forgetShown, selectShown, takeShownCopies } from "../chat/shownSelection";
import type { ShellHostAdapter } from "../chat/types";
import type { ShellProjectRow, Target } from "../sidebar/index";
import {
  SideChatController,
  createSideChatStore,
  type SideChatStore,
  type SideExecutableThreadEntry,
  type SidePaneSnapshot,
  type SideParentOwner,
  type SideSelectionState,
} from "./sideController";

export type SidePaneObserver = {
  onControllerReady?: (controller: SideChatController | null) => void;
  onStateChange?: (snapshot: SidePaneSnapshot) => void;
};

export type SidePaneProps = {
  host: ShellHostAdapter;
  target: Target;
  project?: ShellProjectRow;
  /** 响应式读取当前项目最新 serviceGeneration；代际变更时同步作废旧代 V2 能力。 */
  getServiceGeneration?: () => string | undefined;
  store?: SideChatStore;
  owner?: SideParentOwner;
  initialSelection?: SideSelectionState;
  onSelectionChange?: (selection: SideSelectionState) => void;
  initialExecutableThreads?: SideExecutableThreadEntry[];
  onExecutableThreadsChange?: (threads: SideExecutableThreadEntry[]) => void;
  close: () => void;
  onFocusAreaChange?: (area: FirstResponderKind) => void;
  onComposingChange?: (composing: boolean) => void;
  onCloseFocusReturn?: () => void;
  observer?: SidePaneObserver;
};

function parseSideMarkdown(text: string): TextViewDocument {
  const parser = new MarkdownDocument();
  return parser.update(text);
}

function watchAccessibilityLabel(state: SidePaneSnapshot): string {
  if (state.watchState === "fresh") return tr("Side conversation · Live watch");
  if (state.watchState === "watching") return tr("Side conversation · Subscribing");
  if (state.watchState === "stale") return tr("Side conversation · Watch stale");
  return tr("Side conversation");
}

function policyShortLabel(state: SidePaneSnapshot): string {
  if (state.activeSideId && state.activePolicy === "unknown") return tr("Unverified policy");
  if (!state.sideExecutableV2) return tr("Read-only");
  if (state.activePolicy === "sideExecutableV2") return tr("Executable V2");
  return tr("Read-only · V2 ready");
}

/**
 * 右侧 Inspector Side-chat 面板（1:1 对齐 Electron SideChatPane）：
 * - 单行 46pt 顶栏 + 默认收起的相关讨论/上下文抽屉；
 * - 居中空态与诊断恢复卡，消息样式与主对话一致（右侧用户气泡 + 无卡片 Markdown 助手 + 悬停复制）；
 * - 一体化圆角输入卡片，独立维护 `"side"` IME 组合态与 per-thread 草稿；
 * - 严格按 Host `sideExecutableV2` 与已确认策略门控可执行模式，通过独立 `session.watch` 槽订阅旁聊。
 */
export function SidePane(props: SidePaneProps) {
  const owner = props.host.authority?.();
  const sideStore =
    props.store ??
    createSideChatStore(
      owner ? JSON.stringify([owner.hostId, owner.principal]) : "side-default",
    );
  const controller = new SideChatController({
    host: props.host,
    projectId: props.target.projectId,
    aliasProjectId: props.project?.alias?.projectId,
    sourceId: props.project?.alias?.sourceId,
    serviceGeneration: props.getServiceGeneration?.() ?? props.project?.serviceGeneration,
    sourceThreadId: props.target.threadId,
    store: sideStore,
    owner: props.owner,
    initialSelection: props.initialSelection,
    onSelectionChange: props.onSelectionChange,
    initialExecutableThreads: props.initialExecutableThreads,
    onExecutableThreadsChange: props.onExecutableThreadsChange,
    onChange(next) {
      view.set(next);
      props.observer?.onStateChange?.(next);
    },
  });

  const view = signal<SidePaneSnapshot>(controller.snapshot());
  const draft = computed(() => view().draft);
  const contextOpen = signal(false);
  const composing = signal(false);
  const copyFeedback = signal<CopyFeedbackState | null>(null);
  const copyNotice = signal("");
  const copyController = new CopyFeedbackController(
    (state) => copyFeedback.set(state),
    (message) => copyNotice.set(message),
  );
  const selectionOwner = {};
  takeShownCopies(selectionOwner);
  const sideCodeBlockActions = (): TextViewCodeAction[] => [{ id: "copy", label: tr("Copy") }];
  const handleSideCodeBlockAction = (event: TextViewCodeActionEvent) => {
    if (event.id === "copy" && event.code.code) {
      void Clipboard.writeText(event.code.code).catch(() => {});
    }
  };
  useLayerEntry({
    id: `side.context.${props.target.projectId}.${props.target.threadId}`,
    kind: "popover",
    open: () => contextOpen(),
    onDismiss: () => contextOpen.set(false),
  });
  const docCache = new Map<string, { text: string; doc: TextViewDocument }>();

  const getAssistantDoc = (key: string, text: string): TextViewDocument => {
    const cached = docCache.get(key);
    if (cached && cached.text === text) return cached.doc;
    const doc = parseSideMarkdown(text);
    docCache.set(key, { text, doc });
    if (docCache.size > 128) {
      const oldest = docCache.keys().next().value;
      if (oldest) docCache.delete(oldest);
    }
    return doc;
  };

  if (props.getServiceGeneration) {
    effect(() => {
      controller.setServiceGeneration(props.getServiceGeneration!());
    });
  }

  props.observer?.onControllerReady?.(controller);
  void controller.init();

  cleanup(() => {
    props.observer?.onControllerReady?.(null);
    copyController.dispose();
    // 仅释放本面板持有的 "side" IME 组合态，绝不抹除主输入框或 Find 的组合态。
    composing.set(false);
    props.onComposingChange?.(false);
    void controller.dispose();
  });

  const handleClose = () => {
    void controller.dispose();
    props.close();
    props.onCloseFocusReturn?.();
  };

  // 回车提交、普通发送与可执行 V2 创建统一经组合态守卫入口。
  const submitIfNotComposing = () => {
    if (composing() || !view().canSend) return;
    void controller.sendQuestion();
  };

  const createExecutableIfNotComposing = () => {
    if (composing() || !view().canCreateExecutable) return;
    void controller.createExecutableSide();
  };

  return (
    <View
      testID="side.pane"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {/* 单行 46pt 顶栏，与主工作区 TitleBar 齐平（无双行截断副标题或实现术语） */}
      <View
        testID="inspector.header"
        style={{
          height: TITLE_BAR_HEIGHT,
          paddingLeft: 12,
          paddingRight: 8,
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: elevationLadder(colorScheme()).L1,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Icon icon={MessageSquare} size={15} class={iconClassFor(colorScheme(), "muted")} />
        <Text
          style={{
            flex: 1,
            color: surfacePalette(colorScheme()).text,
            fontSize: 13.5,
            fontWeight: "600",
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {tr("Side Chat")}
        </Text>
        {() =>
          view().activePolicy === "sideExecutableV2" ? (
            <View
              testID="side.v2.badge"
              style={{
                paddingLeft: 6,
                paddingRight: 6,
                paddingTop: 2,
                paddingBottom: 2,
                borderRadius: 999,
                backgroundColor: navSelectedFill(colorScheme()),
              }}
            >
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  fontWeight: "500",
                  color: surfacePalette(colorScheme()).text,
                }}
              >
                {tr("Executable V2")}
              </Text>
            </View>
          ) : null
        }
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="side.new"
          accessibilityLabel={tr("New side chat")}
          tooltip={<Tooltip>{tr("New side chat")}</Tooltip>}
          onPress={() => void controller.startNewDraft()}
        >
          <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="side.context.toggle"
          selected={contextOpen()}
          accessibilityLabel={tr("Context and discussions")}
          onPress={() => contextOpen.set(!contextOpen())}
        >
          <Icon
            icon={SlidersHorizontal}
            size={14}
            class={iconClassFor(colorScheme(), contextOpen() ? "default" : "muted")}
          />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="side.refresh"
          accessibilityLabel={tr("Refresh side discussions")}
          tooltip={<Tooltip>{tr("Refresh")}</Tooltip>}
          onPress={() => void controller.refreshDiscussions()}
        >
          <Icon icon={RefreshCw} size={13} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="side.close"
          accessibilityLabel={tr("Close Side Chat")}
          tooltip={<Tooltip>{tr("Close")}</Tooltip>}
          onPress={handleClose}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      {/* 默认收起的相关讨论、上下文快照与 V2 线程面板 */}
      {() => {
        if (!contextOpen()) return null;
        const s = view();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        return (
          <View
            testID="side.context.card"
            style={{
              maxHeight: 240,
              borderBottomWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surface,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 8,
              paddingBottom: 10,
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text
                testID="side.policy.label"
                style={{
                  fontSize: tokens.typography.micro,
                  fontWeight: "500",
                  color: palette.muted,
                }}
              >
                {policyShortLabel(s)}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                {s.activeSideId ? (
                  <SurfaceButton
                    testID="side.context.load"
                    label={s.evidenceLoading ? tr("Loading…") : tr("Reload context")}
                    compact
                    variant="ghost"
                    disabled={s.evidenceLoading}
                    onPress={() => void controller.loadContext()}
                  />
                ) : null}
                {s.sideExecutableV2 ? (
                  <SurfaceButton
                    testID="side.executable.create"
                    label={tr("New Executable")}
                    compact
                    variant="secondary"
                    disabled={composing() || !s.canCreateExecutable}
                    onPress={createExecutableIfNotComposing}
                  />
                ) : null}
              </View>
            </View>

            <Scroll style={{ maxHeight: 185 }}>
              <View style={{ gap: 8 }}>
                {s.discussions.length > 0 ? (
                  <View style={{ gap: 2 }}>
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        color: palette.muted,
                        marginBottom: 2,
                      }}
                    >
                      {tr("Related discussions")}
                    </Text>
                    {s.discussions.map((item, idx) => {
                      const activeItem = s.activeSideId === item.id;
                      const itemTitle = item.preview?.trim() || tr("Side discussion {0}", idx + 1);
                      return (
                        <BaseButton
                          testID={`side.discussion.${item.id}`}
                          accessibilityLabel={itemTitle}
                          accessibilityState={{ selected: activeItem }}
                          onPress={() => void controller.selectSideThread(item.id)}
                          style={{
                            borderRadius: 8,
                            paddingLeft: 8,
                            paddingRight: 8,
                            paddingTop: 6,
                            paddingBottom: 6,
                            backgroundColor: activeItem ? navSelectedFill(scheme) : "transparent",
                          }}
                        >
                          <Text
                            style={{
                              fontSize: tokens.typography.meta,
                              fontWeight: activeItem ? "500" : "400",
                              color: palette.text,
                              numberOfLines: 1,
                              textOverflow: "ellipsis",
                            }}
                          >
                            {itemTitle}
                          </Text>
                        </BaseButton>
                      );
                    })}
                  </View>
                ) : null}

                {s.executableThreads.length > 0 ? (
                  <View testID="side.executable.list" style={{ gap: 4 }}>
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        color: palette.muted,
                      }}
                    >
                      {tr("Executable threads")}
                    </Text>
                    {s.executableThreads.map((entry) => (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <SurfaceButton
                          testID={`side.executable.thread.${entry.threadId}`}
                          variant="secondary"
                          compact
                          active={s.activeSideId === entry.threadId}
                          label={`V2 ${entry.threadId.slice(0, 8)}`}
                          onPress={() => void controller.selectSideThread(entry.threadId)}
                        />
                        <SurfaceButton
                          testID={`side.executable.close.${entry.threadId}`}
                          variant="ghost"
                          compact
                          disabled={Boolean(entry.closing) || !s.sideExecutableV2}
                          label={entry.closing ? tr("Closing…") : tr("Close")}
                          onPress={() => void controller.closeExecutableSide(entry.threadId)}
                        />
                      </View>
                    ))}
                  </View>
                ) : null}

                <View style={{ gap: 4 }}>
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      color: palette.muted,
                    }}
                  >
                    {tr("Thread context")}
                  </Text>
                  {s.evidence.length === 0 ? (
                    <Text
                      style={{
                        fontSize: tokens.typography.meta,
                        color: palette.muted,
                      }}
                    >
                      {s.activeSideId
                        ? s.evidenceLoading
                          ? tr("Loading thread context…")
                          : tr("No context excerpts loaded yet.")
                        : tr("Starts with a snapshot of this conversation.")}
                    </Text>
                  ) : (
                    <View style={{ gap: 6 }}>
                      {s.evidence.map((row) => (
                        <View
                          style={{
                            padding: 8,
                            borderRadius: 8,
                            backgroundColor: palette.bg,
                            borderWidth: 1,
                            borderColor: palette.border,
                            gap: 2,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: tokens.typography.meta,
                              color: palette.text,
                            }}
                          >
                            {row.text}
                          </Text>
                        </View>
                      ))}
                      {s.evidenceCursor ? (
                        <SurfaceButton
                          testID="side.context.more"
                          label={tr("Load more context")}
                          compact
                          variant="ghost"
                          disabled={s.evidenceLoading}
                          onPress={() => void controller.loadContext(s.evidenceCursor ?? undefined)}
                        />
                      ) : null}
                    </View>
                  )}
                </View>
              </View>
            </Scroll>
          </View>
        );
      }}

      {/* 未决日志恢复横幅（纵向堆叠，避免窄宽下被挤成单字列） */}
      {() => {
        const s = view();
        if ((s.recoveryPhase === "idle" || s.recoveryPhase === "recovered") &&
            (s.sending || !s.pendingEntries.length)) return null;
        const dismissible = s.dismissibleRequestId;
        const isRecovered = s.recoveryPhase === "recovered";
        return (
          <View class="px-3 pt-2.5">
            <View
              testID="side.recovery.banner"
              role="alert"
              class="flex-col gap-2 rounded-lg border border-border bg-surface px-3 py-2.5"
            >
              <View class="flex-row items-center gap-1.5">
                <Icon
                  icon={TriangleAlert}
                  size={14}
                  class={isRecovered ? "text-muted-foreground shrink-0" : "text-warning shrink-0"}
                />
                <Text class="flex-1 text-xs font-semibold text-foreground">
                  {tr("Side chat recovery")}
                </Text>
              </View>
              <Text
                testID="side.recovery.status"
                class="w-full text-xs text-muted-foreground"
              >
                {statusText(s.recoveryMessage || "") || tr("Pending side-chat submission requires confirmation.")}
              </Text>
              {s.pendingEntry || dismissible ? (
                <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                  {s.pendingEntry ? (
                    <Button
                      variant="outline"
                      size="xs"
                      testID="side.recovery.check"
                      disabled={s.recoveryPhase === "recovering"}
                      onPress={() => void controller.recoverPending(s.pendingEntry!.key)}
                    >
                      {s.recoveryPhase === "recovering" ? tr("Recovering…") : tr("Check recovery")}
                    </Button>
                  ) : null}
                  {dismissible ? (
                    <Button
                      variant="outline"
                      size="xs"
                      testID="side.recovery.dismiss"
                      onPress={() => void controller.dismissPending(dismissible)}
                    >
                      {tr("Dismiss")}
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </View>
            {s.pendingEntry && s.pendingEntries.length > 1 ? (
              <View class="flex-row flex-wrap gap-1 mt-1.5">
                {s.pendingEntries
                  .filter((entry) => entry.key !== s.pendingEntry!.key)
                  .map((entry) => (
                    <SurfaceButton
                      testID={`side.recovery.check.${entry.key}`}
                      label={tr("Recover {0} ({1})", entry.key, entry.requestId.slice(0, 8))}
                      compact
                      variant="ghost"
                      disabled={s.recoveryPhase === "recovering"}
                      onPress={() => void controller.recoverPending(entry.key)}
                    />
                  ))}
              </View>
            ) : null}
          </View>
        );
      }}

      {/* 消息滚动区 / 居中空态与诊断态 */}
      {() => {
        const s = view();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        // 区分正常发送/切换/订阅中的忙态与真实不可用故障，避免首发发送中误报 tr("Side Chat unavailable")。
        const isTransientBusy = s.sending || s.switching || s.watchState === "watching";
        const blockingReason =
          !isTransientBusy && !s.pendingEntry && !s.canSend ? s.sendDisabledReason : "";
        const diagnosticText = s.error || blockingReason;

        // 仍可提交时在草稿旁显示拒绝原因，沿用发送按钮重试，不引导用户重连。
        if (s.turns.length === 0 && !(s.canSend && s.error)) {
          if (diagnosticText) {
            return (
              <View
                testID="side.transcript"
                accessibilityLabel={watchAccessibilityLabel(s)}
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: tokens.spacing.xl,
                }}
              >
                <View testID="side.error" style={{ width: "100%", maxWidth: 320 }}>
                  <Empty>
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Icon
                          icon={TriangleAlert}
                          size={18}
                          class={iconClassFor(scheme, "muted")}
                        />
                      </EmptyMedia>
                      <EmptyTitle>{tr("Side Chat unavailable")}</EmptyTitle>
                      <EmptyDescription>{statusText(diagnosticText)}</EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                      <View style={{ flexDirection: "row", justifyContent: "center" }}>
                        <Button
                          variant="outline"
                          size="xs"
                          testID="side.retry"
                          onPress={() => void controller.retry()}
                        >
                          {tr("Retry")}
                        </Button>
                      </View>
                    </EmptyContent>
                  </Empty>
                </View>
              </View>
            );
          }

          return (
            <View
              testID="side.transcript"
              accessibilityLabel={watchAccessibilityLabel(s)}
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: tokens.spacing.xl,
              }}
            >
              <View testID="side.transcript.empty" style={{ width: "100%", maxWidth: 300 }}>
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon
                        icon={MessageSquare}
                        size={18}
                        class={iconClassFor(scheme, "muted")}
                      />
                    </EmptyMedia>
                    <EmptyTitle>{tr("Side Chat")}</EmptyTitle>
                    <EmptyDescription>
                      {s.sending
                        ? tr("Sending…")
                        : s.switching || s.watchState === "watching"
                          ? tr("Loading discussion…")
                          : s.activeSideId
                            ? tr("Waiting for a reply…")
                            : tr("Ask a quick question about this thread without interrupting your main conversation.")}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </View>
            </View>
          );
        }

        return (
          <View style={{ flex: 1 }}>
            {diagnosticText ? (
              <View
                style={{
                  marginLeft: 12,
                  marginRight: 12,
                  marginTop: 8,
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: calmNoticeColors(scheme).border,
                  backgroundColor: calmNoticeColors(scheme).bg,
                }}
              >
                <Text
                  testID="side.error"
                  accessibilityLiveRegion="polite"
                  style={{
                    fontSize: tokens.typography.meta,
                    color: calmNoticeColors(scheme).text,
                  }}
                >
                  {statusText(diagnosticText)}
                </Text>
              </View>
            ) : null}
            {copyNotice() ? (
              <View
                testID="side.link.notice"
                style={{
                  marginLeft: 12,
                  marginRight: 12,
                  marginTop: 6,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                  {statusText(copyNotice())}
                </Text>
              </View>
            ) : null}
            <Scroll
              testID="side.transcript"
              accessibilityLabel={watchAccessibilityLabel(s)}
              style={{ flex: 1 }}
            >
              <View
                style={{
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 12,
                  paddingBottom: 12,
                  gap: 12,
                }}
              >
                {s.turns.map((turn, turnIdx) => (
                  <View style={{ gap: 10 }}>
                    {turn.items.map((item, itemIdx) => {
                      const text = extractItemText(item);
                      const msgKey = `${turn.id ?? turnIdx}/${item.id ?? itemIdx}`;
                      if (item.type === "userMessage") {
                        return (
                          <View
                            style={{
                              alignSelf: "flex-end",
                              maxWidth: "82%",
                              borderRadius: 16,
                              borderWidth: tokens.border.standard,
                              borderColor: palette.userBorder,
                              paddingLeft: 12,
                              paddingRight: 12,
                              paddingTop: 8,
                              paddingBottom: 8,
                              backgroundColor: palette.userBubble,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: tokens.typography.body,
                                lineHeight: 20,
                                color: palette.text,
                              }}
                            >
                              {text}
                            </Text>
                          </View>
                        );
                      }
                      const itemKind = item.originalType ?? item.type;
                      if (itemKind === "dynamicToolCall") {
                        const toolName = (item.tool ?? "").trim();
                        const toolLabel =
                          toolName === "side_context_read"
                            ? tr("Read conversation context")
                            : toolName
                              ? toolName.replace(/_/g, " ")
                              : tr("Tool");
                        const statusRaw = (item.status ?? "").trim().toLowerCase();
                        const outcomeRaw = (item.execution?.outcome ?? "").trim().toLowerCase();
                        const statusLabel =
                          outcomeRaw === "failed" || outcomeRaw === "denied" || statusRaw === "failed"
                            ? tr("Failed")
                            : statusRaw === "completed" || outcomeRaw === "succeeded"
                              ? tr("Completed")
                              : statusRaw === "inprogress" || statusRaw === "running"
                                ? tr("Running")
                                : "";
                        return (
                          <View testID={`side.tool.${msgKey}`} class="flex-row items-center gap-1.5">
                            <Text class="text-xs text-muted-foreground">
                              {statusLabel ? `${toolLabel} · ${statusLabel}` : toolLabel}
                            </Text>
                          </View>
                        );
                      }
                      const hasVisibleText = text.trim().length > 0;
                      if (!hasVisibleText) return null;
                      const feedback = copyFeedback();
                      const isThis = feedback?.key === msgKey;
                      const copied = isThis && feedback.label === "Copied";
                      return (
                        <View class="group" style={{ width: "100%", gap: 4 }}>
                          <TextView
                            testID={`side.markdown.${msgKey}`}
                            document={getAssistantDoc(msgKey, text)}
                            selectable
                            style={{ width: "100%" }}
                            styles={markdownViewStyles(scheme)}
                            links="report"
                            codeBlockActions={sideCodeBlockActions()}
                            onCodeBlockAction={handleSideCodeBlockAction}
                            onSelectionChange={(event) => {
                              const selected = event.text ?? "";
                              if (selected.trim()) {
                                selectShown(selectionOwner, selected, () => selected);
                              } else {
                                forgetShown(selectionOwner);
                              }
                            }}
                            onLinkPress={(event) => {
                              // 对齐 Electron 只读侧聊：绝不直接调用系统浏览器打开链接，改为复制并提示从主会话打开。
                              void copyController.copy(`link:${msgKey}`, event.url);
                              copyNotice.set(
                                tr("Side chat does not open links directly. Link copied — open it from the main conversation."),
                              );
                            }}
                          />
                          <View
                            class={isThis ? "opacity-100" : "opacity-0 group-hover:opacity-100"}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly={!isThis}
                              testID={`side.copy.${msgKey}`}
                              accessibilityLabel={isThis ? statusText(feedback.label) : tr("Copy message")}
                              onPress={() => void copyController.copy(msgKey, text)}
                            >
                              <Icon
                                icon={copied ? Check : Copy}
                                size={12}
                                class={iconClassFor(scheme, "muted")}
                              />
                              {isThis ? statusText(feedback.label) : null}
                            </Button>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                ))}
              </View>
            </Scroll>
          </View>
        );
      }}

      {/* 一体化圆角输入卡片（对齐主对话 Composer） */}
      <View
        style={{
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 12,
        }}
      >
        <View
          testID="side.composer.card"
          style={{
            borderRadius: 16,
            borderCurve: "continuous",
            borderWidth: composing() ? 1 : hairlineTokens(colorScheme()).width,
            borderColor: composing()
              ? surfacePalette(colorScheme()).warningText
              : composerSurfaceColors(colorScheme()).border,
            backgroundColor: composerSurfaceColors(colorScheme()).bg,
            paddingLeft: 12,
            paddingRight: 10,
            paddingTop: 8,
            paddingBottom: 8,
            gap: 6,
          }}
        >
          <Input
            testID="side.composer.input"
            accessibilityLabel={tr("Side chat message")}
            multiline
            submitBehavior="submit"
            placeholder={tr("Ask a side question…")}
            value={draft()}
            onFocus={() => props.onFocusAreaChange?.("side")}
            onBlur={() => props.onFocusAreaChange?.("other")}
            onCompositionChange={(event) => {
              composing.set(event.composing);
              props.onComposingChange?.(event.composing);
            }}
            onChange={(event) => controller.setDraft(event.value)}
            onKeyDown={(event) => {
              if (!composing() && event.key === "Escape" && contextOpen()) {
                contextOpen.set(false);
              }
            }}
            onSubmit={submitIfNotComposing}
            style={{
              minHeight: 34,
              paddingTop: 2,
              paddingBottom: 2,
              fontSize: tokens.typography.body,
              color: surfacePalette(colorScheme()).text,
            }}
          />
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            }}
          >
            {() => {
              const s = view();
              if (s.activeSideId) return null;
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              return (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <BaseButton
                    testID="side.scope.none"
                    accessibilityLabel={tr("Context only")}
                    accessibilityState={{ selected: s.workspaceAccess === "none" }}
                    onPress={() => controller.setWorkspaceAccess("none")}
                    style={{
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: 999,
                      backgroundColor:
                        s.workspaceAccess === "none" ? navSelectedFill(scheme) : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        fontWeight: s.workspaceAccess === "none" ? "500" : "400",
                        color: s.workspaceAccess === "none" ? palette.text : palette.muted,
                      }}
                    >
                      {tr("Context only")}
                    </Text>
                  </BaseButton>
                  <BaseButton
                    testID="side.scope.readonly"
                    accessibilityLabel={tr("Read-only repo")}
                    accessibilityState={{ selected: s.workspaceAccess === "readOnly" }}
                    onPress={() => controller.setWorkspaceAccess("readOnly")}
                    style={{
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: 999,
                      backgroundColor:
                        s.workspaceAccess === "readOnly" ? navSelectedFill(scheme) : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        fontWeight: s.workspaceAccess === "readOnly" ? "500" : "400",
                        color: s.workspaceAccess === "readOnly" ? palette.text : palette.muted,
                      }}
                    >
                      {tr("Read-only repo")}
                    </Text>
                  </BaseButton>
                </View>
              );
            }}
            <View style={{ flex: 1 }} />
            {() => {
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const disabled = composing() || !view().canSend;
              const emptyDraft = !view().draft.trim();
              const mutedSend = disabled || emptyDraft;
              return (
                <BaseButton
                  testID="side.composer.send"
                  accessibilityLabel={view().sending ? tr("Sending side question") : tr("Send side question")}
                  disabled={disabled}
                  onPress={submitIfNotComposing}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: tokens.radius.pill,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: mutedSend ? palette.pillBg : palette.accent,
                    opacity: disabled ? 0.55 : mutedSend ? 0.72 : 1,
                  }}
                >
                  <Icon
                    icon={ArrowUp}
                    size={14}
                    class={iconClassFor(scheme, mutedSend ? "muted" : "inverted")}
                  />
                </BaseButton>
              );
            }}
          </View>
        </View>
      </View>
    </View>
  );
}
