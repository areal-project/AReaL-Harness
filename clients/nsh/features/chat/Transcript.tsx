import { scheduleDomain, listSchedules, markScheduleRead, threadFindings, watchScheduleDomain } from "../tasks/scheduleDomain";
import type { ScheduleFinding } from "../../../client-ts/src/schedules/index.ts";
import { ThreadIndex } from "../../../client-ts/src/session/navigation.ts";
import { SwarmBadge, userBubbleStyle } from "./UserBubble";
import type { ImageSize, LocalImage } from "../../../client-ts/src/composer-session/index.ts";
import type { NormalizedScheduleTask } from "../../../client-ts/src/schedules/index.ts";
import { expandInherited } from "../../../client-ts/src/history-projection/inherited.ts";
import { statusText, tr, uiLocale } from "../../shared/i18n";
import {
  Image,
  List,
  Scroll,
  Text,
  View,
  cleanup,
  colorScheme,
  computed,
  effect,
  reduceMotion,
  signal,
  untracked,
  type ListRef,
  type ViewProps,
  type ViewRef,
} from "nsh";
import { windowState } from "nsh/desktop";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import {
  Button as BaseButton,
  Input,
  TextView,
  type TextViewCodeBlock,
  type TextViewDocument,
  type TextViewImage,
  type TextViewImageContext,
  type TextViewRange,
  type TextViewRef,
} from "nsh/base";
import { forgetShown, selectShown, takeShownCopies } from "./shownSelection";
import { Icon } from "nsh-icon";
import {
  Activity,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  CodeXml,
  Copy,
  Minimize2,
  RotateCcw,
  X,
} from "nsh-icon-lucide";
import { Badge, Button, Spinner, Tooltip } from "nsh-longbridge";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import {
  BREAKPOINTS,
  EDGE_FADE,
  SUBTLE_COLOR_TRANSITION,
  calmNoticeColors,
  iconClassFor,
  markdownViewStyles,
  transcriptHorizontalPadding,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  normalizeWorkspacePath,
  openWorkspaceFileExternal,
  resolveStreamLink,
} from "../files/fileRouting";
import { openExternalUrl } from "../../shared/urls";
import type { AdvancedSnapshot } from "./advancedController";
import type { Selection, TranscriptAnchor } from "./advancedProjection";
import type { FeedbackTarget, Rating } from "./advancedRpc";
import { MermaidBlock } from "./MermaidBlock";
import { AttachmentPreviewList } from "./AttachmentPreview";
import type { ChatFeatureProps } from "./ChatFeature";
import { ForkActionButton, InheritedTurnsHeader } from "./ForkActionAndInheritedHeader";
import { fetchHostWorkspaceMedia, inferHostMediaOperation } from "./hostMedia";
import { StreamImageModal, type LightboxImage } from "./StreamImageModal";
import { TurnUsagePopover } from "./TurnUsagePopover";
import { UserFeedbackBar } from "./UserFeedbackBar";
import { assistantFooterActionsClass, isAssistantFooterActionsPinned } from "./assistantFooter";
import { UserPromptEditPanel, UserPromptEditTrigger } from "./UserPromptEditPanel";
import {
  KeyedStore,
  findToolAtSearchOffset,
  formatBytes,
  formatDurationMs,
  previewToDataUrl,
} from "./chatFormat";
import { CopyFeedbackController, type CopyFeedbackState } from "./copy";
import type { LoadState } from "./decisions";
import { projectItem } from "./projection";
import {
  ReadingFollowController,
  captureReadingAnchor,
  currentDpr,
  measureAnchorDrift,
  resolveAnchorOffsetPt,
  type Anchor,
} from "./readingAnchor";
import { Rows, type Hit, type Row } from "./rows";
import {
  ReasoningCard,
  ToolEventCard,
  expandToolCard,
  type ToolEventStores,
} from "./ToolEventCard";
import { TurnActivityLine } from "./TurnActivityLine";
import { TurnExecutionGroup } from "./TurnExecutionGroup";
import { TurnFileSummaryCard } from "./TurnFileSummaryCard";
import { PreviewCache } from "./previewCache";
import {
  ScheduledTaskCard, LiveScheduledTaskCard,
  ScheduledTriggerNotice,
  parseSavedScheduleToolItem,
  resolveScheduledTurnTaskName,
} from "./ScheduledTriggerNotice";
import { formatSwarmWakeLabel, parseSwarmWakeEvent } from "../swarm/wakeMessage";
import type { ReadingSnapshot, TimelineItem, TurnFileSummary } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type TranscriptAdvancedCallbacks = {
  snapshot: () => AdvancedSnapshot | undefined;
  onBeginEdit: () => void;
  onChangeEdit: (text: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: () => void;
  onCheckEditStatus: () => void;
  onFork: (turnId: string) => void;
  onReadUsage: () => void;
  onRate: (target: FeedbackTarget, rating: Rating) => void;
  onReasonChange: (target: FeedbackTarget, reason: string) => void;
  onSubmitFeedback: (target: FeedbackTarget) => void;
  onCheckFeedbackStatus: () => void;
  onRetryAvailability: () => void;
  providerName?: (id: string) => string | undefined;
  onInspectTrajectory: (turnId: string) => void;
  onSelectText: (selection: Selection) => void;
  clearQuote: (rowKey?: string) => void;
  onRowsChange: (anchors: TranscriptAnchor[]) => void;
  onVisibleRowChange: (firstVisibleRow: number, atEnd: boolean) => void;
  onRetryInherited: () => void;
  jumpSignal?: () => { seq: number; row: number } | null;
};

export function Transcript(props: {
  chat: ChatFeatureProps;
  imageSizes?: ReadonlyMap<string, ImageSize>;
  optimisticId?: () => string | undefined;
  pendingImage?: (uri: string) => LocalImage | undefined;
  scheduledTasks?: () => readonly NormalizedScheduleTask[];
  workflow: ExistingThreadWorkflow;
  snapshot: () => ReadingSnapshot;
  publish: (s: ReadingSnapshot) => void;
  fail: (s: string) => void;
  advanced?: TranscriptAdvancedCallbacks;
  composerPopup?: () => boolean;
  horizontalPadding?: () => number;
}) {
  const { chat, workflow } = props;
  const bridge = new ThreadIndex();
  const source = signal(new Rows(props.snapshot()));
  const transport = chat.host && scheduleDomain(chat.host);
  const findings = signal<readonly ScheduleFinding[]>([]);
  const liveTasks = signal<readonly NormalizedScheduleTask[]>([]);
  const seen = new Map<string, number>();
  let request = 0;
  const refreshSchedules = async () => {
    if (!transport) return;
    const visit = ++request;
    const { projectId, threadId } = chat;
    try {
      const [tasks, posts] = await Promise.all([
        listSchedules(transport, [], projectId), threadFindings(transport, projectId, threadId),
      ]);
      if (visit !== request || chat.threadId !== threadId || chat.projectId !== projectId) return;
      liveTasks.set(tasks);
      if (JSON.stringify(untracked(findings)) !== JSON.stringify(posts)) findings.set(posts);
    } catch {
      if (visit === request) liveTasks.set([]);
    }
  };
  if (transport) {
    const close = watchScheduleDomain(transport, () => void refreshSchedules(), () => {
      request++;
      liveTasks.set([]);
      findings.set([]);
    }, chat.projectId);
    cleanup(() => { request++; close(); });
  }
  const liveCard = (taskId: string, rowKey: string) => {
    if (!transport || !source().scheduleAnchors.has(rowKey)) return null;
    const task = liveTasks().find(item => item.id === taskId);
    return task ? <LiveScheduledTaskCard task={task} locale={uiLocale()} transport={transport}
      onOpen={chat.onOpenScheduledTask} refresh={() => void refreshSchedules()} /> : null;
  };
  const finding = signal(false),
    query = signal(""),
    hits = signal<Hit[]>([]),
    active = signal(-1),
    loading = signal(false);
  const copyFeedback = signal<CopyFeedbackState | null>(null);
  const copyController = new CopyFeedbackController(
    (state) => copyFeedback.set(state),
    (message) => props.fail(message),
  );
  const follow = new ReadingFollowController();
  const unread = signal(false);
  const followTick = signal(0);
  const bumpFollow = () => followTick.set(followTick() + 1);
  const expandedGroups = new KeyedStore<boolean>();
  const toolStores: ToolEventStores = {
    expandedTools: new KeyedStore<boolean>(),
    toolDetails: new KeyedStore<LoadState<TimelineItem>>(),
    toolDiffs: new KeyedStore<LoadState<TurnFileSummary>>(),
    rawRecords: new KeyedStore<boolean>(),
  };
  const turnFilesCache = new KeyedStore<LoadState<TurnFileSummary>>();
  const expandedTurnFiles = new KeyedStore<boolean>();
  const previewCache = new PreviewCache();
  const expandedPreviews = new KeyedStore<boolean>();
  const lightbox = signal<LightboxImage | null>(null);
  const expandedReasoning = new KeyedStore<boolean>();
  const expandedFailures = new KeyedStore<boolean>();
  const openUsagePopovers = new KeyedStore<boolean>();
  const deferredItems = new KeyedStore<LoadState<TimelineItem>>();
  const deferredMarkdownCache = new Map<string, { text: string; doc: TextViewDocument }>();
  const selectionOwner = {};
  takeShownCopies(selectionOwner, chat.clipboardWriter);
  const mediaProjectId = () => chat.projectAlias?.projectId ?? chat.projectId;

  function handleStreamLinkPress(rawUrl: string) {
    const resolved = resolveStreamLink(rawUrl, chat.workspaceRoot);
    if (resolved.kind === "anchor") return;
    if (resolved.kind === "http") {
      void openExternalUrl(resolved.url).then((opened) => {
        if (!opened && !disposed) {
          props.fail(tr("Could not open link. Only http and https links are allowed."));
        }
      });
      return;
    }
    if (resolved.kind === "blocked") {
      if (!disposed) {
        props.fail(tr("Blocked link: {0}", statusText(resolved.reason)));
      }
      return;
    }
    if (resolved.previewKind === "external") {
      const ops = chat.externalFileOps;
      const intent = ops?.selection ? ++ops.selection.id : undefined;
      void openWorkspaceFileExternal(resolved.path, chat.workspaceRoot, ops).then(
        (res) => {
          if (res.ok || res.cancelled || disposed || intent !== ops?.selection?.id || ops?.current?.() === false) return;
          if (chat.onOpenFile) {
            chat.onOpenFile(resolved.path, resolved.line);
          } else {
            props.fail(tr("Could not open file externally: {0}", statusText(res.reason)));
          }
        },
      );
      return;
    }
    if (chat.onOpenFile) {
      chat.onOpenFile(resolved.path, resolved.line);
    } else if (!disposed) {
      props.fail(tr("File preview pane is unavailable."));
    }
  }

  function loadMarkdownImage(relPath: string, key: string) {
    const loader = chat.hostMediaLoader ?? fetchHostWorkspaceMedia;
    const projectId = mediaProjectId(), threadId = chat.threadId;
    previewCache.load(key, async (signal, publish) => {
      const value = await loader({ projectId, threadId, path: relPath, operation: "readImage", signal });
      publish({ kind: "ready", value });
    });
  }

  function renderMarkdownImage(value: TextViewImage, context: TextViewImageContext) {
    const label = value.alt || value.title || value.src;
    if (/^data:image\//i.test(value.src)) {
      return (
        <BaseButton
          testID="chat.markdown.image.open"
          accessibilityLabel={label}
          class="my-1 self-start rounded-md overflow-hidden border border-border bg-card hover:opacity-90"
          onPress={() => {
            if (context.link?.url) handleStreamLinkPress(context.link.url);
            else lightbox.set({ src: value.src, title: label });
          }}
        >
          <Image
            testID="chat.markdown.image"
            accessibilityLabel={label}
            src={value.src}
            fadeDuration={0}
            class="w-72 h-44 object-contain"
          />
        </BaseButton>
      );
    }
    if (/^https?:\/\//i.test(value.src)) {
      return (
        <View class="my-1 rounded-sm border border-border bg-surface px-2 py-1">
          <Text class="text-xs text-muted-foreground">{label}</Text>
        </View>
      );
    }
    const normalized = normalizeWorkspacePath(value.src, chat.workspaceRoot, true);
    if (!normalized.ok || inferHostMediaOperation(normalized.path) !== "readImage") {
      return (
        <View
          testID="chat.markdown.image.blocked"
          class="my-1 rounded-sm border border-border bg-surface px-2 py-1"
        >
          <Text class="text-xs text-muted-foreground">
            {tr("Image unavailable: {0}", label)}
          </Text>
        </View>
      );
    }
    const relPath = normalized.path;
    const key = "markdown:" + relPath;
    const epoch = previewCache.epoch;
    const release = previewCache.retain(key);
    let live = true;
    cleanup(() => { live = false; release(); });
    queueMicrotask(() => {
      if (live && !disposed && epoch === previewCache.epoch && !previewCache.peek(key)) {
        loadMarkdownImage(relPath, key);
      }
    });
    return (
      <View testID={`chat.markdown.image.box.${relPath}`} class="my-1 self-start">
        {() => {
          const state = previewCache.get(key);
          if (state?.kind === "loading") {
            return (
              <View class="flex-row items-center gap-1.5 rounded-sm border border-border bg-surface px-2.5 py-1.5">
                <Spinner size="xs" />
                <Text class="text-xs text-muted-foreground">{tr("Loading image…")}</Text>
              </View>
            );
          }
          if (!state || state.kind === "error") {
            return (
              <View class="flex-row items-center gap-2 rounded-sm border border-border bg-surface px-2.5 py-1.5">
                <Text class="text-xs text-muted-foreground">{label}</Text>
                <Button size="xs" variant="ghost" onPress={() => loadMarkdownImage(relPath, key)}>
                  {tr("Retry")}
                </Button>
                {chat.onOpenFile ? (
                  <Button size="xs" variant="ghost" onPress={() => chat.onOpenFile?.(relPath)}>
                    {tr("Open in Files")}
                  </Button>
                ) : null}
              </View>
            );
          }
          let dataUrl = "";
          try {
            dataUrl = previewToDataUrl(state.value);
          } catch {
            return (
              <Text class="text-xs text-muted-foreground">
                {tr("Could not render image preview")}
              </Text>
            );
          }
          const meta = `${state.value.mimeType} · ${formatBytes(state.value.totalBytes)}`;
          return (
            <BaseButton
              testID={`chat.markdown.image.open.${relPath}`}
              accessibilityLabel={label}
              class="self-start rounded-md overflow-hidden border border-border bg-card hover:opacity-90"
              onPress={() => {
                if (context.link?.url) {
                  handleStreamLinkPress(context.link.url);
                } else {
                  lightbox.set({
                    src: dataUrl,
                    title: label,
                    meta,
                    workspacePath: relPath,
                  });
                }
              }}
            >
              <Image
                testID={`chat.markdown.image.${relPath}`}
                accessibilityLabel={label}
                src={dataUrl}
                fadeDuration={0}
                class="w-72 h-44 object-contain"
              />
            </BaseButton>
          );
        }}
      </View>
    );
  }

  function promptText(text: string, matches: TextViewRange[] = [], currentIndex: number | null = null) {
    const palette = surfacePalette(colorScheme());
    return (
      <TextView
        testID={currentIndex === null ? "chat.user.text" : "chat.match"}
        selectable
        document={{ blocks: [{ type: "paragraph", content: [{ type: "text", text }] }] }}
        styles={{ paragraph: { fontSize: tokens.typography.body, lineHeight: 21, color: palette.text } }}
        searchMatches={matches}
        currentSearchMatch={currentIndex}
        onSelectionChange={({ text: selected }) => {
          selectShown(selectionOwner, selected ?? "", () => selected ?? "");
        }}
      />
    );
  }

  const tail = () => props.snapshot().turns.at(-1);
  const streamingTurn = computed(() => tail()?.status === "inProgress" ? tail()?.id : undefined);
  const codeRenderer = (row: Row) => {
    let index = 0;
    return (block: TextViewCodeBlock) => block.language?.toLowerCase() === "mermaid"
      ? <MermaidBlock source={block.code} streaming={streamingTurn() === row.turnId} writer={chat.clipboardWriter} />
      : renderCode(block, JSON.stringify([row.key, block.id ?? index++]));
  };
  const renderCode = (block: TextViewCodeBlock, key: string) => {
    const palette = () => surfacePalette(colorScheme());
    return (
      <View style={{ width: "100%", backgroundColor: palette().codeBlockBg, borderRadius: tokens.radius.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 4 }}>
          <Icon icon={CodeXml} size={14} class={iconClassFor(colorScheme(), "muted")} />
          <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: palette().muted, numberOfLines: 1 }}>
            {block.language || tr("Code")}
          </Text>
          <Button size="xs" variant="ghost" testID="chat.code.copy"
            onPress={() => void copyController.copy(key, block.code, chat.clipboardWriter)}>
            {() => {
              const feedback = copyFeedback();
              return feedback?.key === key ? statusText(feedback.label) : tr("Copy");
            }}
          </Button>
        </View>
        <TextView selectable codeBlockLanguageLabel={false}
          document={{ blocks: [{ ...block, type: "codeBlock", wrap: true }] }}
          styles={markdownViewStyles(colorScheme())} style={{ width: "100%" }} />
      </View>
    );
  };

  // 仅在按钮内部订阅反馈，避免重建相邻的 Markdown 视图并丢失文本选区。
  function messageCopyButton(key: string, copy: () => void) {
    const feedback = () => {
      const current = copyFeedback();
      return current?.key === key ? current : null;
    };
    const label = () => feedback() ? statusText(feedback()!.label) : null;
    return (
      <Button variant="ghost" size="xs" iconOnly={!feedback()} testID={`copy.${key}`}
        accessibilityLabel={label() ?? tr("Copy message")} onPress={copy}>
        <Icon icon={feedback()?.ok ? Check : Copy} size={13} class={iconClassFor(colorScheme(), "muted")} />
        {() => label()}
      </Button>
    );
  }

  // 独立子组件订阅复制/高级操作状态以切换 hover-reveal 常显态，避免外层单元格重建 TextView。
  function AssistantFooterActions(footerProps: {
    rowKey: string;
    turnId?: string;
    itemId?: string;
    includeAdvanced?: boolean;
    children: ViewProps["children"];
  }) {
    const pinned = () =>
      isAssistantFooterActionsPinned({
        rowKey: footerProps.rowKey,
        turnId: footerProps.turnId ?? "",
        itemId: footerProps.itemId ?? "",
        copiedKey: copyFeedback()?.key,
        usageOpen: Boolean(openUsagePopovers.get(footerProps.rowKey)),
        advanced:
          footerProps.includeAdvanced && props.advanced && hasAdvanced()
            ? props.advanced.snapshot()
            : null,
      });
    return (
      <View
        testID={`chat.assistantFooter.actions.${footerProps.rowKey}`}
        class={assistantFooterActionsClass(pinned())}
      >
        {footerProps.children}
      </View>
    );
  }

  function deferredDocumentFor(rowKey: string, text: string): TextViewDocument {
    const cached = deferredMarkdownCache.get(rowKey);
    if (cached) deferredMarkdownCache.delete(rowKey);
    const entry = cached?.text === text ? cached : { text, doc: new MarkdownDocument().update(text) };
    deferredMarkdownCache.set(rowKey, entry);
    if (deferredMarkdownCache.size > 256) {
      const oldest = deferredMarkdownCache.keys().next();
      if (!oldest.done) deferredMarkdownCache.delete(oldest.value);
    }
    return entry.doc;
  }
  // 激活历史会话时用量和权限会连续刷新，页脚内部订阅即可，正文无需反复卸载。
  const hasAdvanced = computed(() => Boolean(props.advanced?.snapshot()));
  let lastGeneration = props.snapshot().generation ?? 0;
  const rowViewRefs = new Map<string, ViewRef>();
  const textViewRefs = new Map<string, TextViewRef>();
  let list: ListRef | undefined,
    disposed = false,
    restoring = false,
    restored = false,
    syncProgrammaticScroll = false;
  let queryVersion = 0;
  let desiredMatch: { query: string; rowKey: string; startUtf16: number } | null = null;

  cleanup(() => {
    disposed = true;
    queryVersion++;
    source().streaming?.dispose();
    copyController.dispose();
    expandedGroups.clear();
    toolStores.expandedTools.clear();
    toolStores.toolDetails.clear();
    toolStores.toolDiffs.clear();
    toolStores.rawRecords.clear();
    turnFilesCache.clear();
    expandedTurnFiles.clear();
    previewCache.dispose();
    expandedPreviews.clear();
    lightbox.set(null);
    expandedReasoning.clear();
    expandedFailures.clear();
    openUsagePopovers.clear();
    deferredItems.clear();
    deferredMarkdownCache.clear();
  });

  function runProgrammaticScroll(action: () => void) {
    // 仅在同步发起原生滚动的瞬间标记为程序滚动，绝不覆盖异步期间到达的用户手势滚动。
    syncProgrammaticScroll = true;
    try {
      action();
    } finally {
      syncProgrammaticScroll = false;
    }
  }

  function followTail() {
    if (disposed || restoring || !list || !follow.shouldAutoFollow()) return;
    // Wait for the measured row heights. Scrolling against estimates can move the tail upwards.
    const node = list;
    const generation = follow.interactionGeneration();
    const { threadId, generation: targetGeneration } = source();
    follow.expectScrollToEnd();
    void node.measureScrollPosition().then(() => {
      if (disposed || restoring || node !== list || !follow.shouldAutoFollow() ||
          generation !== follow.interactionGeneration() ||
          source().threadId !== threadId || source().generation !== targetGeneration) return;
      runProgrammaticScroll(() => node.scrollToEnd({ animated: false }));
    });
  }

  function search() {
    const rows = source().rows;
    const currentQuery = query();
    if (!currentQuery) {
      desiredMatch = null;
      if (hits().length) hits.set([]);
      active.set(-1);
      return;
    }
    bridge.replaceFindRows(
      chat.threadId,
      JSON.stringify(
        rows.map((row) => ({
          turnId: row.turnId,
          itemId: row.itemId,
          text: row.searchableText(),
          revision: row.revision,
        })),
      ),
      !!props.snapshot().historyComplete,
    );
    const result: { hits: Hit[] } = JSON.parse(bridge.findInThread(currentQuery));
    const previousHit = hits()[active()];
    const preserveTarget =
      previousHit !== undefined
        ? { rowKey: previousHit.rowKey, startUtf16: previousHit.startUtf16 }
        : desiredMatch && desiredMatch.query === currentQuery
          ? { rowKey: desiredMatch.rowKey, startUtf16: desiredMatch.startUtf16 }
          : null;
    hits.set(result.hits);
    active.set(
      preserveTarget
        ? result.hits.findIndex(
            (h) => h.rowKey === preserveTarget.rowKey && h.startUtf16 === preserveTarget.startUtf16,
          )
        : -1,
    );
  }

  async function step(direction: number) {
    const all = hits();
    const stepQuery = query();
    const version = queryVersion;
    if (!all.length || !list || !stepQuery) return;
    const next =
      active() < 0
        ? direction === 1
          ? 0
          : all.length - 1
        : (active() + direction + all.length) % all.length;
    const hit = all[next],
      index = source().index.get(hit.rowKey);
    if (index === undefined) return;
    const hitRow = source().at(index);
    if (hitRow?.view.kind === "executionGroup") {
      // 命中折叠工具组内项时按 hit.startUtf16 精确定位对应工具成员，并复用手动展开逻辑触发详情/Diff 补读。
      expandedGroups.set(`${hitRow.turnId}:${hitRow.view.group.id}`, true);
      const matchedTool = findToolAtSearchOffset(hitRow.view.group, hit.startUtf16);
      if (matchedTool) {
        expandToolCard(props.workflow, toolStores, hitRow.turnId, matchedTool);
      }
    }
    desiredMatch = { query: stepQuery, rowKey: hit.rowKey, startUtf16: hit.startUtf16 };
    runProgrammaticScroll(() => {
      list?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    });
    await list.measureScrollPosition();
    if (disposed || version !== queryVersion || query() !== stepQuery) return;
    // 无关行的流式更新在 await 期间可能重建 hits()，按查询词与目标命中复核而非直接作废。
    const latestHits = hits();
    const resolvedIdx = latestHits.findIndex(
      (candidate) =>
        candidate.rowKey === hit.rowKey &&
        candidate.startUtf16 === hit.startUtf16 &&
        bridge.isCurrentHit(candidate.rowKey, candidate.revision),
    );
    if (resolvedIdx >= 0) {
      const resolvedHit = latestHits[resolvedIdx];
      active.set(resolvedIdx);
      const rowIdx = source().index.get(resolvedHit.rowKey);
      const row = rowIdx !== undefined ? source().at(rowIdx) : undefined;
      if (row) {
        textViewRefs
          .get(row.key)
          ?.revealRange({ start: resolvedHit.startUtf16, end: resolvedHit.endUtf16 });
      }
    }
  }

  function close() {
    queryVersion++;
    desiredMatch = null;
    finding.set(false);
    query.set("");
    search();
    chat.onComposingChange?.(false, "find");
    chat.onFocusAreaChange?.("other");
    chat.onFindClose?.();
  }

  effect(() => {
    const open = chat.findOpen;
    if (open !== undefined)
      untracked(() => {
        finding.set(open);
        if (!open) {
          queryVersion++;
          desiredMatch = null;
          query.set("");
          search();
        }
      });
  });

  effect(() => {
    const move = chat.findStepSignal;
    if (move?.seq) untracked(() => void step(move.direction === "next" ? 1 : -1));
  });

  async function measureRowBox(
    rowKey: string,
  ): Promise<{ width: number; height: number } | undefined> {
    try {
      const measured = await rowViewRefs.get(rowKey)?.measure();
      if (!measured) return undefined;
      return { width: measured.bounds.size.width, height: measured.bounds.size.height };
    } catch {
      return undefined;
    }
  }

  async function position(expectedInteraction?: number): Promise<Anchor | undefined> {
    const baseline = expectedInteraction ?? follow.interactionGeneration();
    const rows = source();
    const p = await list?.measureScrollPosition();
    if (!p || disposed || rows !== source() || follow.interactionGeneration() !== baseline) return;
    const row = rows.at(p.index);
    const box = row ? await measureRowBox(row.key) : undefined;
    if (disposed || rows !== source() || follow.interactionGeneration() !== baseline) return;
    return captureReadingAnchor({
      firstVisibleKey: row?.key ?? null,
      offsetPt: p.offset,
      atEnd: follow.isAtEnd(),
      doc: row?.type === "agentMessage" ? row.document() : undefined,
      plainText: row?.searchableText() ?? "",
      rowWidthPt: box?.width,
      rowHeightPt: box?.height,
      dpr: currentDpr(),
    });
  }

  async function restore(
    anchor: Anchor,
    startInteraction: number,
    options?: { reportFailure?: boolean },
  ) {
    const rows = source();
    const index = rows.rows.findIndex((r) => r.key === anchor.firstVisibleKey);
    if (!list || index < 0 || disposed) return;
    if (follow.interactionGeneration() !== startInteraction) return;
    const row = rows.at(index);
    const box = row ? await measureRowBox(row.key) : undefined;
    if (disposed || follow.interactionGeneration() !== startInteraction) return;
    const targetOffsetPt = resolveAnchorOffsetPt(
      anchor,
      row?.type === "agentMessage" ? row.document() : undefined,
      row?.searchableText() ?? "",
      box?.height,
      box?.width,
    );
    const dpr = currentDpr();
    for (let i = 0; i < 3 && !disposed; i++) {
      // 从采样前到最后一次滚动全程共用同一交互代次，用户任何拖拽或滚动立即中止校正。
      if (follow.interactionGeneration() !== startInteraction) return;
      const after = await position(startInteraction);
      if (disposed || !after || follow.interactionGeneration() !== startInteraction) return;
      if (after.firstVisibleKey === anchor.firstVisibleKey) {
        const metrics = measureAnchorDrift(targetOffsetPt, after.offsetPt, dpr);
        if (metrics.withinBudget && (metrics.driftPt ?? 0) <= 1) {
          const settled = { ...after, metrics };
          follow.recordStableAnchor(settled, startInteraction);
          chat.onAnchorChange?.(settled);
          return;
        }
      }
      runProgrammaticScroll(() => {
        list?.scrollToIndex({ index, viewOffset: -targetOffsetPt, animated: false });
      });
    }
    if (disposed || follow.interactionGeneration() !== startInteraction) return;
    const final = await position(startInteraction);
    if (!final || disposed || follow.interactionGeneration() !== startInteraction) return;
    const metrics = measureAnchorDrift(targetOffsetPt, final.offsetPt, dpr);
    const settled = { ...final, metrics };
    follow.recordStableAnchor(settled, startInteraction);
    chat.onAnchorChange?.(settled);
    if (
      options?.reportFailure !== false &&
      (final.firstVisibleKey !== anchor.firstVisibleKey || !metrics.withinBudget)
    ) {
      props.fail(tr("Reading position shifted"));
    }
  }

  async function older() {
    if (loading() || props.snapshot().historyComplete || !chat.capabilities.canLoadHistory) return;
    loading.set(true);
    let anchor: Anchor | undefined;
    let startInteraction = follow.interactionGeneration();
    try {
      await workflow.older(async () => {
        // 在异步测量开始前锁定交互代次，防止采样间隙用户拖动仍被旧锚拉回。
        startInteraction = follow.interactionGeneration();
        anchor = await position(startInteraction);
        if (anchor && follow.interactionGeneration() === startInteraction) {
          restoring = true;
        }
      }, props.publish);
      if (anchor && follow.interactionGeneration() === startInteraction) {
        await restore(anchor, startInteraction, { reportFailure: true });
      }
    } catch {
      if (!disposed) props.fail(tr("Could not load earlier messages. Existing messages are intact."));
    } finally {
      restoring = false;
      loading.set(false);
    }
  }

  async function handleCopyText(key: string, text: string) {
    await copyController.copy(key, text, chat.clipboardWriter);
  }

  async function handleCopyRow(row: Row) {
    const text = row.view.kind === "userMessage" ? row.view.copyText : row.text;
    await handleCopyText(row.key, text);
  }

  effect(() => {
    const req = props.advanced?.jumpSignal?.();
    if (!req || !list) return;
    untracked(() => {
      follow.onUserDragStart();
      bumpFollow();
      runProgrammaticScroll(() => {
        list?.scrollToIndex({ index: req.row, viewPosition: 0, animated: false });
      });
      props.advanced?.onVisibleRowChange(req.row, false);
    });
  });

  effect(() => {
    const snapshot = props.snapshot();
    const posts = findings();
    untracked(() => {
      const nextGen = snapshot.generation ?? 0;
      if (nextGen !== lastGeneration || snapshot.threadId !== source().threadId) {
        follow.cancelPendingEnd();
        props.advanced?.clearQuote();
        forgetShown(selectionOwner);
        deferredMarkdownCache.clear();
        lastGeneration = nextGen;
        toolStores.toolDetails.clear();
        toolStores.toolDiffs.clear();
        turnFilesCache.clear();
        previewCache.clear();
        expandedPreviews.clear();
        lightbox.set(null);
        openUsagePopovers.clear();
        deferredItems.clear();
      }
      const prevRows = source();
      const rows = new Rows(snapshot, prevRows, !reduceMotion(), followTail, posts);
      if (rows.threadId !== prevRows.threadId || rows.generation !== prevRows.generation || follow.isAtEnd())
        unread.set(false);
      else if (rows.newReply) unread.set(true);
      source.set(rows);
      if (!restored || rows.length !== prevRows.length ||
          rows.rows.some((row, i) => row.key !== prevRows.at(i).key))
        props.advanced?.onRowsChange(rows.rows.map((row) => ({ turnId: row.turnId, key: row.key })));
      search();
      if (!rows.length || restoring) return;
      const saved = chat.restoreAnchor;
      if (!restored && saved?.threadId === chat.threadId && !saved.atEnd) {
        follow.setRestoredAtEnd(false);
        bumpFollow();
        const startInteraction = follow.interactionGeneration();
        void restore(saved, startInteraction, { reportFailure: true });
      } else if (follow.shouldAutoFollow()) {
        props.advanced?.onVisibleRowChange(rows.length - 1, true);
        followTail();
      } else {
        // 仅当稳定锚点绑定在当前未过期交互代次时才做静默保位，绝不给拖动前的旧锚重标新代次。
        const stamped = follow.currentStableAnchor();
        const anchorKey = stamped?.anchor.firstVisibleKey;
        if (stamped && anchorKey) {
          const prevIdx = prevRows.rows.findIndex((r) => r.key === anchorKey);
          const nextIdx = rows.rows.findIndex((r) => r.key === anchorKey);
          const anchorMovedOrMutated =
            nextIdx >= 0 &&
            (prevIdx !== nextIdx ||
              prevRows.at(prevIdx)?.revision !== rows.at(nextIdx)?.revision);
          if (anchorMovedOrMutated) {
            void restore(stamped.anchor, stamped.interactionGeneration, { reportFailure: false });
          }
        }
      }
      restored = true;
    });
  });

  function rowMatchesFor(row: Row): { matches: TextViewRange[]; currentIndex: number | null } {
    const all = hits();
    if (!all.length) return { matches: [], currentIndex: null };
    const activeHit = all[active()];
    const matches: TextViewRange[] = [];
    let currentIndex: number | null = null;
    for (const hit of all) {
      if (
        hit.rowKey === row.rowKey &&
        hit.revision === row.revision &&
        bridge.isCurrentHit(row.rowKey, row.revision)
      ) {
        if (activeHit === hit) currentIndex = matches.length;
        matches.push({ start: hit.startUtf16, end: hit.endUtf16 });
      }
    }
    return { matches, currentIndex };
  }

  const horizontalPadding = () =>
    props.horizontalPadding
      ? props.horizontalPadding()
      : transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120);

  // 非视觉权威无障碍摘要（仅暴露给 VoiceOver / macOS AXValue，不在生产画面渲染任何调试文案）。
  const transcriptAccessibilityValue = () => {
    const snap = props.snapshot();
    const total = snap.turns.length;
    const completed = snap.turns.filter((t) => t.status === "completed").length;
    const replies = snap.turns.reduce(
      (sum, t) =>
        sum + t.items.filter((i) => i.type === "agentMessage" && i.text.trim().length > 0).length,
      0,
    );
    const lastTurnId = total > 0 ? snap.turns[total - 1].id : "";
    const gw = workflow.gatewayGeneration().slice(0, 8);
    return {
      text: `turns=${total};completed=${completed};replies=${replies};gw=${gw};last=${lastTurnId}`,
    };
  };

  // List 即使收到 undefined 也会为 header 分配布局节点，无高级会话时须省略该属性。
  // 空列表不挂载 header，零自有轮次时由独立滚动区承载同一只读前缀。
  const inheritedOnly = computed(() => expandInherited(props.snapshot().turns.length) &&
    Boolean(props.advanced?.snapshot()?.history?.turns.length || props.advanced?.snapshot()?.reads.history));
  const inheritedHeader = () => {
    const adv = props.advanced;
    const snap = adv?.snapshot();
    if (!adv || (!snap?.history?.turns.length && !snap?.reads.history)) return null;
    return (
      <View
        style={{
          width: "100%",
          maxWidth: (chat.demo ? BREAKPOINTS.readingMaxWidth : BREAKPOINTS.chatTrackWidth) + horizontalPadding() * 2,
          alignSelf: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
        }}
      >
        <InheritedTurnsHeader
          defaultExpanded={expandInherited(props.snapshot().turns.length)}
          turns={() => adv.snapshot()?.history?.turns ?? []}
          readState={() => adv.snapshot()?.reads.history}
          sourceTitle={() => {
            const turns = adv.snapshot()?.history?.turns ?? [];
            const sourceThreadId = [...turns]
              .reverse()
              .find((turn) => turn.inheritedFrom?.trim())
              ?.inheritedFrom?.trim();
            if (!sourceThreadId) return undefined;
            const title = chat.projectThreads
              ?.find((thread) => thread.threadId === sourceThreadId)
              ?.title?.trim();
            return title || undefined;
          }}
          onRetry={adv.onRetryInherited}
          onLinkPress={handleStreamLinkPress}
          renderImage={renderMarkdownImage}
          renderCodeBlock={(block, key) =>
            block.language?.toLowerCase() === "mermaid"
              ? <MermaidBlock source={block.code} streaming={false} writer={chat.clipboardWriter} />
              : renderCode(block, key)
          }
        />
      </View>
    );
  };

  return (
    <View style={{ flex: 1, position: "relative" }}>
      {chat.demo ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: tokens.spacing.xs,
            flexWrap: "wrap",
            paddingLeft: tokens.spacing.lg,
            paddingRight: tokens.spacing.lg,
            paddingTop: 3,
            paddingBottom: 3,
            borderBottomWidth: 1,
            borderColor: surfacePalette(colorScheme()).border,
            backgroundColor: surfacePalette(colorScheme()).surface,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: tokens.spacing.xs,
              flexWrap: "wrap",
            }}
          >
            <SurfaceButton
              variant="ghost"
              compact
              label={finding() ? tr("Close find") : tr("Find")}
              onPress={() => {
                if (finding()) {
                  close();
                } else {
                  chat.onFocusAreaChange?.("find");
                  chat.onFindOpen?.();
                  finding.set(true);
                }
              }}
            />
            {() =>
              finding() ? (
                <View
                  testID="chat.findbar"
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                >
                  <Input
                    testID="chat.find"
                    accessibilityLabel={tr("Find in loaded messages")}
                    autoFocus
                    placeholder={tr("Find in loaded messages")}
                    value={query()}
                    style={{
                      width: 168,
                      paddingLeft: tokens.spacing.sm,
                      paddingRight: tokens.spacing.sm,
                      paddingTop: 4,
                      paddingBottom: 4,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: surfacePalette(colorScheme()).borderStrong,
                      backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
                      color: surfacePalette(colorScheme()).text,
                    }}
                    onFocus={() => chat.onFocusAreaChange?.("find")}
                    onBlur={() => {
                      chat.onComposingChange?.(false, "find");
                      if (!finding()) chat.onFocusAreaChange?.("other");
                    }}
                    onCompositionChange={(event) => {
                      chat.onComposingChange?.(event.composing, "find");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") close();
                    }}
                    onChange={(e) => {
                      queryVersion++;
                      desiredMatch = null;
                      query.set(e.value);
                      active.set(-1);
                      search();
                      void step(1);
                    }}
                    onSubmit={() => void step(1)}
                  />
                  <Text
                    testID="chat.find.count"
                    style={{
                      fontSize: tokens.typography.meta,
                      color: surfacePalette(colorScheme()).muted,
                    }}
                  >
                    {hits().length ? `${active() + 1} / ${hits().length}` : query() ? "0 / 0" : ""}
                  </Text>
                  <SurfaceButton variant="ghost" label={tr("Prev")} onPress={() => void step(-1)} />
                  <SurfaceButton variant="ghost" label={tr("Next")} onPress={() => void step(1)} />
                  <Text
                    testID="chat.find.scope"
                    style={{
                      fontSize: tokens.typography.micro,
                      color: surfacePalette(colorScheme()).muted,
                    }}
                  >
                    {tr("Searches loaded messages only")}
                  </Text>
                </View>
              ) : null
            }
          </View>
          {() =>
            props.snapshot().freshness === "fresh" && !props.snapshot().historyComplete ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                {!finding() ? (
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      color: surfacePalette(colorScheme()).muted,
                    }}
                  >
                    {tr("Searches loaded messages only")}
                  </Text>
                ) : null}
                <SurfaceButton
                  testID="chat.loadEarlier"
                  variant="ghost"
                  compact
                  label={loading() ? tr("Loading…") : tr("Load earlier")}
                  disabled={loading() || !chat.capabilities.canLoadHistory}
                  onPress={() => void older()}
                />
              </View>
            ) : null
          }
        </View>
      ) : (
        <>
          {() =>
            finding() ? (
              <View
                testID="chat.findbar"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: 6,
                  paddingLeft: tokens.spacing.lg,
                  paddingRight: tokens.spacing.md,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderBottomWidth: 1,
                  borderColor: surfacePalette(colorScheme()).border,
                  backgroundColor: surfacePalette(colorScheme()).surface,
                }}
              >
                <Input
                  testID="chat.find"
                  accessibilityLabel={tr("Find in loaded messages")}
                  autoFocus
                  placeholder={tr("Find in thread…")}
                  value={query()}
                  style={{
                    width: 210,
                    paddingLeft: tokens.spacing.sm,
                    paddingRight: tokens.spacing.sm,
                    paddingTop: 4,
                    paddingBottom: 4,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: surfacePalette(colorScheme()).borderStrong,
                    backgroundColor: surfacePalette(colorScheme()).bg,
                    fontSize: tokens.typography.meta,
                    color: surfacePalette(colorScheme()).text,
                  }}
                  onFocus={() => chat.onFocusAreaChange?.("find")}
                  onBlur={() => {
                    chat.onComposingChange?.(false, "find");
                    if (!finding()) chat.onFocusAreaChange?.("other");
                  }}
                  onCompositionChange={(event) => {
                    chat.onComposingChange?.(event.composing, "find");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") close();
                  }}
                  onChange={(e) => {
                    queryVersion++;
                    desiredMatch = null;
                    query.set(e.value);
                    active.set(-1);
                    search();
                    void step(1);
                  }}
                  onSubmit={() => void step(1)}
                />
                <Text
                  testID="chat.find.count"
                  style={{
                    fontSize: tokens.typography.meta,
                    color: surfacePalette(colorScheme()).muted,
                    minWidth: 36,
                  }}
                >
                  {hits().length ? `${active() + 1} / ${hits().length}` : query() ? "0 / 0" : ""}
                </Text>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  accessibilityLabel={tr("Previous match")}
                  onPress={() => void step(-1)}
                >
                  <Icon icon={ChevronUp} size={14} class={iconClassFor(colorScheme(), "muted")} />
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  accessibilityLabel={tr("Next match")}
                  onPress={() => void step(1)}
                >
                  <Icon icon={ChevronDown} size={14} class={iconClassFor(colorScheme(), "muted")} />
                </Button>
                {!props.snapshot().historyComplete ? (
                  <Text
                    testID="chat.find.scope"
                    style={{
                      fontSize: tokens.typography.micro,
                      color: surfacePalette(colorScheme()).muted,
                    }}
                  >
                    {tr("Loaded only")}
                  </Text>
                ) : null}
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="chat.find.close"
                  accessibilityLabel={tr("Close find")}
                  onPress={close}
                >
                  <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
                </Button>
              </View>
            ) : null
          }
          {() =>
            props.snapshot().freshness === "fresh" && !props.snapshot().historyComplete ? (
              <View
                style={{
                  alignItems: "center",
                  paddingTop: 6,
                  paddingBottom: 2,
                }}
              >
                <Button
                  variant="ghost"
                  size="xs"
                  testID="chat.loadEarlier"
                  disabled={loading() || !chat.capabilities.canLoadHistory}
                  onPress={() => void older()}
                >
                  {loading() ? tr("Loading…") : tr("Load earlier")}
                </Button>
              </View>
            ) : null
          }
        </>
      )}
      {() => inheritedOnly() ? (
        <Scroll class="flex-1">{inheritedHeader}</Scroll>
      ) : null}
      <List
        testID="chat.list"
        role="list"
        accessibilityLabel={tr("Conversation messages")}
        accessibilityValue={transcriptAccessibilityValue()}
        ref={(node) => {
          list = node;
        }}
        each={source()}
        estimatedItemSize={64}
        keyExtractor={Rows.renderKey}
        {...(props.advanced ? { header: () => props.snapshot().turns.length ? inheritedHeader() : null } : {})}
        initialScrollAtEnd
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 0 }}
        fadingEdgeLength={{ start: EDGE_FADE.start, end: 0 }}
        onViewableItemsChange={(info) => {
          if (transport && !transport.getConnectionState().readOnly) {
            const visible = new Map<string, number>();
            for (const {index} of info.viewableItems) {
              if (typeof index !== "number") continue;
              const view = source().at(index)?.view;
              if (view?.kind !== "scheduleFinding") continue;
              const { taskId, progressSeq } = view.finding;
              const task = liveTasks().find(row => row.id === taskId);
              if (task && progressSeq > Math.max(task.readProgressSeq ?? 0, seen.get(taskId) ?? 0))
                visible.set(taskId, Math.max(progressSeq, visible.get(taskId) ?? 0));
            }
            for (const [id, seq] of visible) {
              seen.set(id, seq);
              void markScheduleRead(transport, chat.projectId, id, seq).catch(() => {
                if (seen.get(id) === seq) seen.delete(id);
              });
            }
          }
          const firstIndex = info.viewableItems
            .map((item) => item.index)
            .filter((idx): idx is number => typeof idx === "number" && idx >= 0)
            .sort((a, b) => a - b)[0];
          if (firstIndex !== undefined) {
            props.advanced?.onVisibleRowChange(firstIndex, follow.isAtEnd());
          }
        }}
        onWheel={(event) => {
          if (event.delta.y >= 0) return;
          follow.onUserDragStart();
          bumpFollow();
        }}
        onScrollDragStart={() => {
          follow.onUserDragStart();
          bumpFollow();
          const adv = props.advanced;
          const quote = adv?.snapshot()?.quote;
          if (adv && quote) {
            const key = quote.part.sourceRowId;
            const node = textViewRefs.get(key);
            const clearIfCurrent = () => {
              if (!disposed && adv.snapshot()?.quote === quote) adv.clearQuote(key);
            };
            if (!node) clearIfCurrent();
            else void node.selectedText().then(text => {
              if (!text.trim()) clearIfCurrent();
            }, clearIfCurrent);
          }
        }}
        onLoadMoreAtStart={() => void older()}
        onScroll={(e) => {
          follow.onScroll({
            contentHeight: e.contentSize.height,
            offsetY: e.offset.y,
            viewportHeight: e.size.height,
            isProgrammatic: syncProgrammaticScroll,
          });
          bumpFollow();
          if (follow.isAtEnd()) unread.set(false);
          if (follow.isAtEnd() && source().length) {
            props.advanced?.onVisibleRowChange(source().length - 1, true);
          }
          if (!restoring && !syncProgrammaticScroll) {
            const seq = follow.interactionGeneration();
            void position(seq).then((p) => {
              if (p && !restoring && follow.recordStableAnchor(p, seq)) {
                chat.onAnchorChange?.(p);
                const idx = p.firstVisibleKey
                  ? source().rows.findIndex((row) => row.key === p.firstVisibleKey)
                  : -1;
                if (idx >= 0) {
                  props.advanced?.onVisibleRowChange(idx, p.atEnd);
                }
              }
            });
          }
        }}
        style={{
          flex: inheritedOnly() ? 0 : 1,
          paddingTop: tokens.spacing.md,
          // 在视口外留出末条消息的净空，避免虚拟列表额外挂载占位行。
          marginBottom: tokens.spacing.xl,
        }}
      >
        {(row) => {
          // 同一条流式回复只更新正文绑定，保留选区、页脚与控件。回收改绑仍按实际行切换。
          const cell = computed(() => row(), {
            equals: (a, b) => a === b || (a.live && b.live && a.rowKey === b.rowKey),
          });
          let cellView: ViewRef | undefined;
          let textView: TextViewRef | undefined;
          let boundCellKey: string | undefined;
          let boundTextKey: string | undefined;

          const bindCell = (key: string) => {
            if (boundCellKey && boundCellKey !== key && rowViewRefs.get(boundCellKey) === cellView) {
              rowViewRefs.delete(boundCellKey);
            }
            boundCellKey = key;
            if (cellView) rowViewRefs.set(key, cellView);
          };

          const bindText = (key: string) => {
            if (boundTextKey && boundTextKey !== key && textViewRefs.get(boundTextKey) === textView) {
              textViewRefs.delete(boundTextKey);
            }
            boundTextKey = key;
            if (textView) textViewRefs.set(key, textView);
          };

          // 单元格复用改绑 `row()` 时实时迁移与清理 ref，杜绝旧行键指向新行单元格。
          effect(() => {
            const key = row().key;
            bindCell(key);
            bindText(key);
          });

          cleanup(() => {
            if (boundCellKey && rowViewRefs.get(boundCellKey) === cellView) {
              rowViewRefs.delete(boundCellKey);
            }
            if (boundTextKey && textViewRefs.get(boundTextKey) === textView) {
              textViewRefs.delete(boundTextKey);
            }
          });

          if (chat.demo) {
            return (
              <View
                ref={(node) => {
                  cellView = node;
                  bindCell(untracked(() => row().key));
                }}
                testID={row().key}
                role="group"
                accessibilityLabel={
                  row().type === "userMessage"
                    ? tr("Your message")
                    : row().type === "turnFailure"
                      ? tr("Turn failed")
                      : row().type
                }
                style={{
                  marginBottom: tokens.spacing.sm,
                  paddingLeft: tokens.spacing.md,
                  paddingRight: tokens.spacing.md,
                  paddingTop: tokens.spacing.sm,
                  paddingBottom: tokens.spacing.sm,
                  borderRadius: tokens.radius.md,
                  borderWidth: row().type === "userMessage" ? 1 : 0,
                  borderColor:
                    row().type === "userMessage"
                      ? surfacePalette(colorScheme()).userBorder
                      : "transparent",
                  backgroundColor:
                    row().type === "userMessage"
                      ? surfacePalette(colorScheme()).userBubble
                      : surfacePalette(colorScheme()).bg,
                  gap: tokens.spacing.xs,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: tokens.spacing.sm,
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      color:
                        row().type === "turnFailure"
                          ? surfacePalette(colorScheme()).warningText
                          : surfacePalette(colorScheme()).muted,
                    }}
                  >
                    {row().type === "userMessage"
                      ? tr("You")
                      : row().type === "agentMessage"
                        ? tr("Assistant")
                        : row().type === "turnFailure"
                          ? tr("Turn failed")
                          : row().type}
                  </Text>
                  {() => {
                    const r = row();
                    const feedback = copyFeedback();
                    const isThis = feedback?.key === r.key;
                    return (
                      <SurfaceButton
                        testID={`copy.${r.key}`}
                        variant="ghost"
                        compact
                        label={isThis ? statusText(feedback.label) : tr("Copy")}
                        onPress={() => void handleCopyRow(r)}
                      />
                    );
                  }}
                </View>
                {() => {
                  if (row().type === "agentMessage") {
                    return (
                      <TextView
                        ref={(node) => {
                          textView = node;
                          bindText(untracked(() => row().key));
                        }}
                        testID={rowMatchesFor(row()).currentIndex !== null ? "chat.match" : undefined}
                        document={row().document()}
                        selectable
                        searchMatches={rowMatchesFor(row()).matches}
                        currentSearchMatch={rowMatchesFor(row()).currentIndex}
                        style={{ maxWidth: BREAKPOINTS.readingMaxWidth }}
                        styles={markdownViewStyles(colorScheme())}
                        links="report"
                        renderImage={renderMarkdownImage}
                        onLinkPress={(event) => handleStreamLinkPress(event.url)}
                      />
                    );
                  }
                  const r = row();
                  const { matches, currentIndex } = rowMatchesFor(r);
                  if (currentIndex !== null) {
                    const hit = matches[currentIndex];
                    return (
                      <Text
                        testID="chat.match"
                        style={{
                          maxWidth: BREAKPOINTS.readingMaxWidth,
                          fontSize: tokens.typography.body,
                          color: surfacePalette(colorScheme()).text,
                        }}
                      >
                        {r.text.slice(0, hit.start)}
                        <Text
                          style={{
                            backgroundColor: surfacePalette(colorScheme()).accent,
                            color: surfacePalette(colorScheme()).bg,
                          }}
                        >
                          {r.text.slice(hit.start, hit.end)}
                        </Text>
                        {r.text.slice(hit.end)}
                      </Text>
                    );
                  }
                  return (
                    <Text
                      style={{
                        maxWidth: BREAKPOINTS.readingMaxWidth,
                        fontSize: tokens.typography.body,
                        color: surfacePalette(colorScheme()).text,
                      }}
                    >
                      {r.text}
                    </Text>
                  );
                }}
              </View>
            );
          }

          return (
            <View
              style={{
                width: "100%",
                maxWidth: (chat.demo ? BREAKPOINTS.readingMaxWidth : BREAKPOINTS.chatTrackWidth) + horizontalPadding() * 2,
                alignSelf: "center",
                paddingLeft: horizontalPadding(),
                paddingRight: horizontalPadding(),
                marginBottom: row().type === "userMessage" ? tokens.spacing.md : tokens.spacing.lg,
              }}
            >
              <View
                ref={(node) => {
                  cellView = node;
                  bindCell(untracked(() => row().key));
                }}
                testID={row().key}
                role="group"
                accessibilityLabel={
                  row().type === "userMessage"
                    ? tr("Your message")
                    : row().type === "turnFailure"
                      ? tr("Turn failed")
                      : row().type
                }
                class="group w-full"
              >
              {() => {
                const r = cell();
                const view = r.view;
                const scheme = colorScheme();
                const palette = surfacePalette(scheme);
                const notice = calmNoticeColors(scheme);

                if (view.kind === "scheduleFinding") {
                  const entry = view.finding;
                  const zh = uiLocale() === "zh-CN";
                  const label = entry.outcomeKind === "completed" ? (zh ? "已完成" : "Completed") : (zh ? "进展" : "Progress");
                  return <View testID={"chat.finding." + entry.postbackId} class="w-full flex-col gap-2 py-2">
                    <Text class="text-xs font-medium text-muted-foreground">{label + " · " + entry.taskTitleSnapshot}</Text>
                    <Text class="text-sm text-foreground">{entry.summaryText}</Text>
                    {liveCard(entry.taskId, r.rowKey)}
                  </View>;
                }
                if (view.kind === "turnFailure") {
                  return (
                    <TurnActivityLine
                      rowKey={r.key}
                      turn={r.turn}
                      failureOverride={view}
                      expandedFailures={expandedFailures}
                    />
                  );
                }

                if (view.kind === "turnActivity") {
                  return (
                    <TurnActivityLine
                      rowKey={r.key}
                      turn={r.turn}
                      hasAssistantText={view.hasAssistantText}
                      expandedFailures={expandedFailures}
                    />
                  );
                }

                if (view.kind === "turnFileSummary") {
                  return (
                    <TurnFileSummaryCard
                      turnId={view.turnId}
                      filesEditedHint={view.filesEdited}
                      workflow={workflow}
                      summaryCache={turnFilesCache}
                      expandedFiles={expandedTurnFiles}
                      onOpenFile={chat.onOpenFile}
                      onOpenReview={chat.onOpenReview}
                    />
                  );
                }

                if (view.kind === "executionGroup") {
                  return (
                    <TurnExecutionGroup
                      turnId={r.turnId}
                      group={view.group}
                      workflow={workflow}
                      expandedGroups={expandedGroups}
                      toolStores={toolStores}
                      copyFeedback={copyFeedback()}
                      onCopy={(k, text) => void handleCopyText(k, text)}
                      onOpenFile={chat.onOpenFile}
                      workspaceRoot={chat.workspaceRoot}
                      onOpenImage={(img) => lightbox.set(img)}
                      previewCache={previewCache}
                      expandedPreviews={expandedPreviews}
                      projectId={mediaProjectId()}
                      threadId={chat.threadId}
                      hostMediaLoader={chat.hostMediaLoader}
                      externalFileOps={chat.externalFileOps}
                    />
                  );
                }

                if (view.kind === "dynamicToolCall") {
                  const savedSchedule = parseSavedScheduleToolItem(r.source);
                  if (savedSchedule) {
                    const card = liveCard(savedSchedule.task.id, r.rowKey);
                    if (card) return card;
                    if (!source().scheduleAnchors.has(r.rowKey) || transport) {
                      return <Text class="text-xs text-muted-foreground">{savedSchedule.task.title || savedSchedule.task.objective}</Text>;
                    }
                    return (
                      <ScheduledTaskCard
                        task={{
                          id: savedSchedule.task.id,
                          title: savedSchedule.task.title ?? "",
                          objective: savedSchedule.task.objective,
                          objectivePreview: savedSchedule.task.objectivePreview,
                          paused: Boolean(savedSchedule.task.paused),
                          cancelled: Boolean(savedSchedule.task.cancelled),
                          deletedAt: savedSchedule.task.deletedAt,
                          nextRunAt: savedSchedule.task.nextRunAt ?? null,
                          scheduleV2: savedSchedule.task.scheduleV2,
                        }}
                        locale={uiLocale()}
                        onOpen={chat.onOpenScheduledTask}
                      />
                    );
                  }
                  return (
                    <ToolEventCard
                      turnId={r.turnId}
                      tool={view.tool}
                      workflow={workflow}
                      stores={toolStores}
                      copyFeedback={copyFeedback()}
                      onCopy={(k, text) => void handleCopyText(k, text)}
                      onOpenFile={chat.onOpenFile}
                      workspaceRoot={chat.workspaceRoot}
                      onOpenImage={(img) => lightbox.set(img)}
                      previewCache={previewCache}
                      expandedPreviews={expandedPreviews}
                      projectId={mediaProjectId()}
                      threadId={chat.threadId}
                      hostMediaLoader={chat.hostMediaLoader}
                      externalFileOps={chat.externalFileOps}
                    />
                  );
                }

                if (view.kind === "reasoning") {
                  return (
                    <ReasoningCard
                      rowKey={r.key}
                      summary={view.summary}
                      expandedStore={expandedReasoning}
                    />
                  );
                }

                if (view.kind === "deferredItem") {
                  const loadState = deferredItems.get(r.key);
                  if (loadState?.kind === "ready") {
                    const loadedView = projectItem(loadState.value, r.turnId);
                    if (loadedView.kind === "userMessage") {
                      const feedback = copyFeedback();
                      const isThis = feedback?.key === r.key;
                      const copied = isThis && feedback.ok;
                      const hasText = loadedView.copyText.trim().length > 0;
                      return (
                        <View style={{ alignItems: "flex-end", width: "100%", gap: 4 }}>
                          <View
                            testID={`deferred.loaded.${r.key}`}
                            style={userBubbleStyle(palette.userBubble, palette.userBorder)}
                          >
                            {loadedView.swarm ? <SwarmBadge itemId={r.itemId} /> : null}
                            {hasText ? promptText(loadedView.copyText) : null}
                            {loadedView.attachments.length > 0 ? (
                              <AttachmentPreviewList
                                rowKey={r.key}
                                items={loadedView.attachments}
                                workflow={workflow}
                                previewCache={previewCache}
                                expandedPreviews={expandedPreviews}
                                variant="user"
                                imageSizes={props.imageSizes}
                                projectId={mediaProjectId()}
                                threadId={chat.threadId}
                                workspaceRoot={chat.workspaceRoot}
                                onOpenImage={(img) => lightbox.set(img)}
                                onOpenFile={chat.onOpenFile}
                                hostMediaLoader={chat.hostMediaLoader}
                                externalFileOps={chat.externalFileOps}
                              />
                            ) : null}
                          </View>
                          {hasText ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly={!isThis}
                              testID={`copy.${r.key}`}
                              accessibilityLabel={isThis ? statusText(feedback.label) : tr("Copy message")}
                              onPress={() => void handleCopyText(r.key, loadedView.copyText)}
                            >
                              <Icon
                                icon={copied ? Check : Copy}
                                size={13}
                                class={iconClassFor(scheme, "muted")}
                              />
                              {isThis ? statusText(feedback.label) : null}
                            </Button>
                          ) : null}
                        </View>
                      );
                    }
                    if (loadedView.kind === "agentMessage") {
                      const hasLoadedText = loadedView.text.trim().length > 0;
                      if (!hasLoadedText) return null;
                      return (
                        <View testID={`deferred.loaded.${r.key}`} style={{ width: "100%", gap: 4 }}>
                          <TextView
                            testID={`deferred.markdown.${r.key}`}
                            document={deferredDocumentFor(r.key, loadedView.text)}
                            selectable
                            style={{ width: "100%" }}
                            styles={markdownViewStyles(scheme)}
                            links="report"
                            renderCodeBlock={codeRenderer(r)}
                            renderImage={renderMarkdownImage}
                            onSelectionChange={(event) => {
                              const selected = event.text ?? "";
                              if (selected.trim()) {
                                selectShown(selectionOwner, selected, () => selected);
                              } else {
                                forgetShown(selectionOwner);
                              }
                            }}
                            onLinkPress={(event) => handleStreamLinkPress(event.url)}
                          />
                          {r.isTurnSettled && r.isFinalAssistantInTurn ? (
                            <View class="flex-row items-center gap-1 pt-0.5">
                              <AssistantFooterActions rowKey={r.key}>
                                {() => messageCopyButton(r.key, () => void handleCopyText(r.key, loadedView.text))}
                              </AssistantFooterActions>
                            </View>
                          ) : null}
                        </View>
                      );
                    }
                    if (loadedView.kind === "agentMedia") {
                      return (
                        <View testID={`deferred.loaded.${r.key}`} style={{ width: "100%", gap: 6 }}>
                          <AttachmentPreviewList
                            rowKey={r.key}
                            items={loadedView.attachments}
                            workflow={workflow}
                            previewCache={previewCache}
                            expandedPreviews={expandedPreviews}
                            variant="agentMedia"
                            projectId={mediaProjectId()}
                            threadId={chat.threadId}
                            workspaceRoot={chat.workspaceRoot}
                            onOpenImage={(img) => lightbox.set(img)}
                            onOpenFile={chat.onOpenFile}
                            hostMediaLoader={chat.hostMediaLoader}
                            externalFileOps={chat.externalFileOps}
                          />
                        </View>
                      );
                    }
                    return (
                      <Text
                        testID={`deferred.loaded.${r.key}`}
                        style={{ fontSize: tokens.typography.body, color: palette.text }}
                      >
                        {loadedView.text}
                      </Text>
                    );
                  }

                  const sizeLabel = formatBytes(view.totalBytes);
                  const triggerLoad = () => {
                    if (deferredItems.peek(r.key)?.kind === "loading") return;
                    void workflow.loadDetail(
                      (actions) => actions.body(r.turnId, view.source),
                      (state) => deferredItems.set(r.key, state),
                    );
                  };
                  return (
                    <View
                      testID={`deferred.card.${r.key}`}
                      role="status"
                      style={{
                        borderRadius: tokens.radius.md,
                        borderWidth: 1,
                        borderColor: view.overLimit ? notice.border : palette.border,
                        backgroundColor: view.overLimit ? notice.bg : palette.surface,
                        padding: tokens.spacing.sm,
                        gap: 6,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: tokens.spacing.xs,
                          flexWrap: "wrap",
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                          <Badge variant="outline">{view.originalType}</Badge>
                          <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>
                            {view.overLimit
                              ? tr("Archived message exceeds the 4 MiB inline load limit{0}.", sizeLabel ? ` (${sizeLabel})` : "")
                              : tr("Archived message omitted from initial page{0}", sizeLabel ? ` · ${sizeLabel}` : "")}
                          </Text>
                        </View>
                        {!view.overLimit ? (
                          <Button
                            variant="outline"
                            size="xs"
                            testID={`deferred.load.${r.key}`}
                            disabled={loadState?.kind === "loading"}
                            onPress={triggerLoad}
                          >
                            {loadState?.kind === "loading" ? tr("Loading…") : tr("Load full message")}
                          </Button>
                        ) : null}
                      </View>
                      {view.previewText ? (
                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            color: palette.muted,
                            numberOfLines: 2,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {view.previewText}
                        </Text>
                      ) : null}
                      {loadState?.kind === "loading" ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Spinner size="xs" />
                          <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                            {tr("Loading full archived content…")}
                          </Text>
                        </View>
                      ) : null}
                      {loadState?.kind === "error" ? (
                        <Text
                          testID={`deferred.error.${r.key}`}
                          style={{ fontSize: tokens.typography.micro, color: notice.text }}
                        >
                          {tr("Could not load message ({0}): {1}", statusText(loadState.code), statusText(loadState.message))}
                        </Text>
                      ) : null}
                    </View>
                  );
                }

                if (view.kind === "userMessage") {
                  const { matches, currentIndex } = rowMatchesFor(r);
                  const feedback = copyFeedback();
                  const isThis = feedback?.key === r.key;
                  const copied = isThis && feedback.ok;
                  const hasText = view.copyText.trim().length > 0;
                  const attachmentMatch = currentIndex !== null && (!hasText || matches[currentIndex].end > view.copyText.length);
                  const textMatches = matches.filter(match => match.end <= view.copyText.length);
                  const adv = props.advanced;
                  const advSnap = adv?.snapshot();
                  const isEditingThis = Boolean(
                    adv &&
                      advSnap &&
                      (advSnap.edit?.itemId === r.itemId ||
                        (advSnap.editableItemId === r.itemId &&
                          advSnap.operations.some(
                            (op) => op.lane === "editMessage" && op.state !== "settled",
                          ))),
                  );

                  if (isEditingThis && adv) {
                    return (
                      <UserPromptEditPanel
                        item={r.source}
                        snapshot={() => adv.snapshot()!}
                        onChange={adv.onChangeEdit}
                        onCancel={adv.onCancelEdit}
                        onSubmit={adv.onSubmitEdit}
                        onCheckStatus={adv.onCheckEditStatus}
                      />
                    );
                  }

                  const isSwarmThread = Boolean(
                    chat.swarm?.member({
                      projectId: chat.projectId,
                      threadId: chat.threadId,
                    }),
                  );
                  const swarmWake = !view.swarm && parseSwarmWakeEvent(view.copyText, {
                    isSwarmThread,
                    hasAttachments: view.attachments.length > 0,
                    isOptimistic: r.turnId === props.optimisticId?.(),
                  });
                  if (swarmWake) {
                    const wakeLabel = formatSwarmWakeLabel(swarmWake);
                    return (
                      <View
                        testID={
                          currentIndex !== null
                            ? "chat.match"
                            : `chat.swarmWakeNotice.${r.itemId}`
                        }
                        accessibilityLabel={wakeLabel}
                        class="w-full flex-row items-center gap-3 py-2"
                      >
                        <View class="flex-1 h-px bg-border" />
                        <Text class="text-[12px] text-muted-foreground shrink-0">
                          {wakeLabel}
                        </Text>
                        <View class="flex-1 h-px bg-border" />
                      </View>
                    );
                  }

                  const canTriggerEdit = Boolean(adv && advSnap?.editableItemId === r.itemId);
                  const firstUserItemId = r.turn?.items?.find(
                    (entry) => entry.type === "userMessage",
                  )?.id;
                  const scheduledTriggerName =
                    firstUserItemId === r.itemId
                      ? resolveScheduledTurnTaskName(r.turn, transport ? liveTasks() : props.scheduledTasks?.(), chat.threadId)
                      : undefined;
                  return (
                    <View style={{ alignItems: "flex-end", width: "100%", gap: 4 }}>
                      {scheduledTriggerName ? (
                        <ScheduledTriggerNotice
                          name={scheduledTriggerName}
                          locale={uiLocale()}
                        />
                      ) : null}
                      <View
                        testID={attachmentMatch ? "chat.match" : r.turnId === props.optimisticId?.() ? "chat.user.bubble.optimistic" : `chat.user.bubble.${r.itemId}`}
                        style={userBubbleStyle(
                          attachmentMatch ? palette.accent : palette.userBubble,
                          attachmentMatch ? palette.accent : palette.userBorder,
                        )}
                      >
                        {view.swarm ? <SwarmBadge itemId={r.itemId} /> : null}
                        {hasText ? promptText(view.copyText, textMatches, attachmentMatch ? null : currentIndex) : null}

                        {view.attachments.length > 0 ? (
                          <AttachmentPreviewList
                            rowKey={r.key}
                            items={view.attachments}
                            workflow={workflow}
                            previewCache={previewCache}
                            expandedPreviews={expandedPreviews}
                            variant="user"
                            imageSizes={props.imageSizes}
                            pendingImage={r.turnId === props.optimisticId?.() ? props.pendingImage : undefined}
                            projectId={mediaProjectId()}
                            threadId={chat.threadId}
                            workspaceRoot={chat.workspaceRoot}
                            onOpenImage={(img) => lightbox.set(img)}
                            onOpenFile={chat.onOpenFile}
                            hostMediaLoader={chat.hostMediaLoader}
                            externalFileOps={chat.externalFileOps}
                          />
                        ) : null}
                      </View>

                      {hasText || canTriggerEdit ? (
                        <View
                          testID={`chat.user.actions.${r.itemId}`}
                          class={isThis ? "opacity-100" : "opacity-55 hover:opacity-100 group-hover:opacity-100"}
                          style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                        >
                          {canTriggerEdit && adv ? (
                            <UserPromptEditTrigger
                              itemId={r.itemId}
                              disabled={() => Boolean(adv.snapshot()?.editDisabled)}
                              onBeginEdit={adv.onBeginEdit}
                            />
                          ) : null}
                          {hasText ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly={!isThis}
                              testID={`copy.${r.key}`}
                              accessibilityLabel={isThis ? statusText(feedback.label) : tr("Copy message")}
                              onPress={() => void handleCopyText(r.key, view.copyText)}
                            >
                              <Icon
                                icon={copied ? Check : Copy}
                                size={13}
                                class={iconClassFor(scheme, "muted")}
                              />
                              {isThis ? statusText(feedback.label) : null}
                            </Button>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                }

                if (view.kind === "agentMedia") {
                  return (
                    <View style={{ width: "100%", gap: 6 }}>
                      {view.attachments.length > 0 ? (
                        <AttachmentPreviewList
                          rowKey={r.key}
                          items={view.attachments}
                          workflow={workflow}
                          previewCache={previewCache}
                          expandedPreviews={expandedPreviews}
                          variant="agentMedia"
                          projectId={mediaProjectId()}
                          threadId={chat.threadId}
                          workspaceRoot={chat.workspaceRoot}
                          onOpenImage={(img) => lightbox.set(img)}
                          onOpenFile={chat.onOpenFile}
                          hostMediaLoader={chat.hostMediaLoader}
                          externalFileOps={chat.externalFileOps}
                        />
                      ) : (
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                          {view.text}
                        </Text>
                      )}
                    </View>
                  );
                }

                if (view.kind === "agentMessage") {
                  const adv = props.advanced;
                  const durationLabel = formatDurationMs(
                    r.turn?.durationMs ??
                      (typeof r.turn?.startedAt === "number" &&
                      typeof r.turn?.completedAt === "number"
                        ? Math.max(0, r.turn.completedAt - r.turn.startedAt)
                        : undefined),
                  );
                  return (
                    <View style={{ width: "100%", gap: 4, paddingBottom: 2 }}>
                      <TextView
                        ref={(node) => {
                          textView = node;
                          bindText(untracked(() => row().key));
                        }}
                        testID={rowMatchesFor(row()).currentIndex !== null ? "chat.match" : undefined}
                        document={row().document()}
                        selectable
                        searchMatches={rowMatchesFor(row()).matches}
                        currentSearchMatch={rowMatchesFor(row()).currentIndex}
                        style={{ width: "100%" }}
                        styles={markdownViewStyles(scheme)}
                        links="report"
                        renderCodeBlock={codeRenderer(r)}
                        renderImage={renderMarkdownImage}
                        onSelectionChange={(event) => {
                          const selected = event.text ?? "";
                          if (!selected.trim()) {
                            forgetShown(selectionOwner);
                            adv?.clearQuote(r.key);
                            return;
                          }
                          selectShown(selectionOwner, selected, () => selected);
                          if (!adv || event.dragging) return;
                          const fullText = row().searchableText();
                          const start =
                            typeof event.start === "number" && event.start >= 0
                              ? event.start
                              : Math.max(0, fullText.indexOf(selected));
                          const end = Math.min(fullText.length, start + selected.length);
                          if (end > start) {
                            adv.onSelectText({
                              turnId: r.turnId,
                              itemId: r.itemId,
                              contentType: "assistant",
                              sourceSessionId: chat.threadId,
                              sourceRowId: r.key,
                              text: fullText,
                              startUtf16: start,
                              endUtf16: end,
                            });
                          }
                        }}
                        onLinkPress={(event) => handleStreamLinkPress(event.url)}
                      />
                      {r.isTurnSettled && r.isFinalAssistantInTurn ? (
                        <View
                          testID={`chat.assistantFooter.${r.key}`}
                          class="flex-row items-center flex-wrap gap-1 pt-0.5"
                        >
                          {durationLabel ? (
                            <Text
                              testID={`chat.assistantFooter.duration.${r.key}`}
                              class="text-[11px] text-muted-foreground pl-0.5 pr-1"
                            >
                              {durationLabel}
                            </Text>
                          ) : null}

                          {adv && hasAdvanced() ? (
                            <TurnUsagePopover
                              providerName={adv.providerName}
                              turnId={r.turnId}
                              usage={() =>
                                adv.snapshot()?.usage.find((u) => u.turnId === r.turnId)?.usage
                              }
                              session={() => adv.snapshot()?.session}
                              sessionReadState={() => adv.snapshot()?.reads.usage}
                              onOpenChange={(isOpen) => {
                                if (isOpen) openUsagePopovers.set(r.key, true);
                                else openUsagePopovers.delete(r.key);
                              }}
                              onReadSessionUsage={adv.onReadUsage}
                            />
                          ) : null}

                          <AssistantFooterActions
                            rowKey={r.key}
                            turnId={r.turnId}
                            itemId={r.itemId}
                            includeAdvanced={Boolean(adv)}
                          >
                            {() => messageCopyButton(r.key, () => void handleCopyRow(row()))}
                            {adv && hasAdvanced() ? (
                              <>
                                <ForkActionButton
                                  turnId={r.turnId}
                                  snapshot={() => adv.snapshot()!}
                                  onFork={adv.onFork}
                                />
                                {() =>
                                  adv.snapshot()?.trajectoryTurns?.has(r.turnId) ? (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      testID={`chat.trajectory.trigger.${r.turnId}`}
                                      accessible={true}
                                      role="button"
                                      accessibilityLabel={tr("Inspect model trajectory")}
                                      onPress={() => adv.onInspectTrajectory(r.turnId)}
                                    >
                                      <Icon
                                        icon={Activity}
                                        size={13}
                                        class={iconClassFor(scheme, "muted")}
                                      />
                                    </Button>
                                  ) : null
                                }
                                {r.isTurnCompleted ? (
                                  <UserFeedbackBar
                                    quiet
                                    target={{ turnId: r.turnId, itemId: r.itemId }}
                                    snapshot={() => adv.snapshot()!}
                                    onRate={adv.onRate}
                                    onReasonChange={adv.onReasonChange}
                                    onSubmit={adv.onSubmitFeedback}
                                    onCheckStatus={adv.onCheckFeedbackStatus}
                                    onRetryAvailability={adv.onRetryAvailability}
                                  />
                                ) : null}
                              </>
                            ) : null}
                          </AssistantFooterActions>
                        </View>
                      ) : null}
                    </View>
                  );
                }

                if (view.kind === "modelRetry") {
                  return (
                    <View
                      role="status"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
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
                      <Icon icon={RotateCcw} size={13} class={iconClassFor(scheme, "muted")} />
                      <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: notice.text }}>
                        {tr("Model retry{0}{1}{2}", view.attempt ? ` #${view.attempt}` : "", view.backoffMs ? ` · ${formatDurationMs(view.backoffMs)}` : "", view.text && view.text !== "modelRetry" ? ` · ${view.text}` : "")}
                      </Text>
                    </View>
                  );
                }

                if (view.kind === "compaction") {
                  return (
                    <View
                      role="status"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        borderRadius: tokens.radius.sm,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        paddingLeft: tokens.spacing.sm,
                        paddingRight: tokens.spacing.sm,
                        paddingTop: 5,
                        paddingBottom: 5,
                      }}
                    >
                      <Icon icon={Minimize2} size={13} class={iconClassFor(scheme, "muted")} />
                      <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: palette.muted }}>
                        {view.text || tr("Context compacted")}
                      </Text>
                      {view.status ? <Badge variant="outline">{view.status}</Badge> : null}
                    </View>
                  );
                }

                return (
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      color: palette.muted,
                    }}
                  >
                    {view.text}
                  </Text>
                );
              }}
              </View>
            </View>
          );
        }}
      </List>
      {() => {
        followTick();
        const incoming = unread();
        const label = incoming ? tr("New messages") : tr("Jump to bottom");
        const button = follow.jumpToBottomButton(() => {
          unread.set(false);
          followTail();
          props.advanced?.onVisibleRowChange(source().length - 1, true);
          bumpFollow();
        });
        if (!button.visible || props.composerPopup?.() || source().length === 0) return null;
        const scheme = colorScheme();
        return (
          <View
            style={{
              position: "absolute",
              bottom: tokens.spacing.sm,
              alignSelf: "center",
              pointerEvents: "box-none",
            }}
          >
            <View class="relative">
              <Button
                variant="outline"
                size="lg"
                iconOnly
                testID={incoming ? "chat.newMessages" : "chat.jumpToBottom"}
                accessibilityLabel={label}
                tooltip={<Tooltip>{label}</Tooltip>}
                class={`rounded-full bg-surface-elevated border-input hover:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
                onPress={() => {
                  button.onPress();
                  bumpFollow();
                }}
              >
                <Icon icon={ArrowDown} size={18} class={iconClassFor(scheme, "default")} />
              </Button>
              {incoming ? (
                <View
                  testID="chat.newMessages.dot"
                  class="pointer-events-none absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-primary"
                />
              ) : null}
            </View>
          </View>
        );
      }}
      {() => {
        const current = lightbox();
        return current ? (
          <StreamImageModal
            image={current}
            close={() => lightbox.set(null)}
            onOpenInFiles={chat.onOpenFile}
          />
        ) : null;
      }}
    </View>
  );
}
