import type { PreviewCache } from "./previewCache";
import { statusText, tr } from "../../shared/i18n";
import { Scroll, Text, View, colorScheme } from "nsh";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import { Button as BaseButton, DiffView, TextView, type TextViewDocument } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  Globe,
  History,
  ListChecks,
  RefreshCw,
  Search,
  SquareTerminal,
  Wrench,
} from "nsh-icon-lucide";
import { Alert, AlertAction, AlertDescription, AlertTitle, Badge, Button, Spinner } from "nsh-longbridge";
import { calmNoticeColors, iconClassFor, l2CardStyle, markdownViewStyles } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";

function fencedBlockDocument(lang: string, body: string): TextViewDocument {
  const fence = body.includes("```") ? "````" : "```";
  return new MarkdownDocument().update(`${fence}${lang}\n${body}\n${fence}`);
}
import { CommandDetailsView } from "./CommandDetailsView";
import { AttachmentPreviewList } from "./AttachmentPreview";
import type { fetchHostWorkspaceMedia } from "./hostMedia";
import type { LightboxImage } from "./StreamImageModal";
import { normalizeWorkspacePath, type ExternalFileOps } from "../files/fileRouting";
import {
  changedFileToPatch,
  estimateDiffViewHeight,
  extractPlanSteps,
  formatDurationMs,
  formatToolResultText,
  toolPrimaryTarget,
  toolStatusPresentation,
  toolVerbLabel,
  type KeyedStore,
} from "./chatFormat";
import type { CopyFeedbackState } from "./copy";
import type { LoadState } from "./decisions";
import {
  conversationPreview,
  mergeCommandRecords,
  toolEvent,
  type AttachmentView,
  type ToolCategory,
  type ToolEvent,
} from "./projection";
import type { TimelineItem, TurnFileSummary } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type ToolEventStores = {
  expandedTools: KeyedStore<boolean>;
  toolDetails: KeyedStore<LoadState<TimelineItem>>;
  toolDiffs: KeyedStore<LoadState<TurnFileSummary>>;
  rawRecords: KeyedStore<boolean>;
};

export type ToolEventCardProps = {
  turnId: string;
  tool: ToolEvent;
  workflow: ExistingThreadWorkflow;
  stores: ToolEventStores;
  copyFeedback?: CopyFeedbackState | null;
  onCopy?: (key: string, text: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  workspaceRoot?: string;
  onOpenImage?: (image: LightboxImage) => void;
  previewCache?: PreviewCache;
  expandedPreviews?: KeyedStore<boolean>;
  projectId?: string;
  threadId?: string;
  hostMediaLoader?: typeof fetchHostWorkspaceMedia;
  externalFileOps?: ExternalFileOps;
};

/** 从文件读写类工具参数提取可安全打开的工作区文件路径与可选行号。 */
function resolveToolFileTarget(
  tool: ToolEvent,
  workspaceRoot?: string,
): { path: string; line?: number } | null {
  if (tool.category !== "fileEdit" && tool.category !== "fileRead") return null;
  if (tool.toolName === "fs_list" || tool.toolName === "environment_info") return null;
  const args = tool.arguments;
  const rawPath =
    typeof args.path === "string"
      ? args.path
      : typeof args.file_path === "string"
        ? args.file_path
        : Array.isArray(args.files) &&
            args.files.length === 1 &&
            args.files[0] &&
            typeof args.files[0] === "object" &&
            typeof (args.files[0] as Record<string, unknown>).path === "string"
          ? String((args.files[0] as Record<string, unknown>).path)
          : "";
  if (!rawPath.trim()) return null;
  const normalized = normalizeWorkspacePath(rawPath, workspaceRoot);
  if (!normalized.ok) return null;
  const rawLine = args.line ?? args.start_line ?? args.startLine;
  const line =
    typeof rawLine === "number" && Number.isSafeInteger(rawLine) && rawLine >= 1
      ? rawLine
      : undefined;
  return { path: normalized.path, line };
}

/** 提取工具返回内容里的 `arealMedia` 图片（对齐 Electron `ToolEvent.tsx`）。 */
function extractToolMediaImages(tool: ToolEvent, turnId: string): AttachmentView[] {
  const images: AttachmentView[] = [];
  for (let i = 0; i < tool.contentItems.length; i++) {
    const part = tool.contentItems[i];
    if (part.type !== "arealMedia" || part.modality !== "image") continue;
    const media = part.media ?? part;
    const uri = media.uri ?? media.url;
    const path = media.path;
    if (!uri && !path) continue;
    images.push({
      type: "image",
      name: media.name || tr("Tool image {0}", i + 1),
      path,
      uri,
      mimeType: media.mimeType || "image/png",
      sizeBytes: media.sizeBytes,
      preview: conversationPreview(tool.source, turnId, uri),
    });
  }
  return images;
}

function categoryIcon(category: ToolCategory, toolName?: string) {
  if (toolName === "read_history") return History;
  switch (category) {
    case "command":
      return SquareTerminal;
    case "fileEdit":
      return FileDiff;
    case "fileRead":
      return FileText;
    case "search":
      return Search;
    case "browser":
      return Globe;
    case "subagent":
      return Bot;
    case "plan":
      return ListChecks;
    default:
      return Wrench;
  }
}

/**
 * 统一工具调用卡片：
 * - 完整覆盖 command / fileEdit / fileRead / search / browser / subagent / plan / generic；
 * - 展开 `detailsOmitted` 时调用 `workflow.loadDetail(a => a.body(turnId, tool.source), publish)`，
 *   显式展示 loading / error（含 code 与 message）；
 * - 文件编辑工具展开时按需读取单工具 diff 并复用 `nsh/base` `<DiffView>`（限高可滚）。
 */
export function requestToolBodyDetail(
  workflow: ExistingThreadWorkflow,
  stores: ToolEventStores,
  turnId: string,
  tool: ToolEvent,
) {
  const k = `${turnId}:${tool.callId}`;
  if (stores.toolDetails.peek(k)?.kind === "loading") return;
  const members = tool.command?.processRecords ?? [tool.source];
  void workflow.loadDetail(
    async (actions) => {
      const resolved: TimelineItem[] = [];
      for (const member of members) {
        if (member.type === "historyDeferred") {
          resolved.push(await actions.body(turnId, member));
        } else {
          resolved.push(member);
        }
      }
      return resolved.length > 1 ? mergeCommandRecords(resolved) : resolved[0];
    },
    (state) => stores.toolDetails.set(k, state),
  );
}

export function requestToolDiffDetail(
  workflow: ExistingThreadWorkflow,
  stores: ToolEventStores,
  turnId: string,
  tool: ToolEvent,
) {
  const k = `${turnId}:${tool.callId}`;
  if (stores.toolDiffs.peek(k)?.kind === "loading") return;
  void workflow.loadDetail(
    (actions) => actions.files(turnId, tool.source.id),
    (state) => stores.toolDiffs.set(k, state),
  );
}

/** 展开工具卡片并复用统一的详情补读与单工具 Diff 加载逻辑（供手动点击与查找定位共用）。 */
export function expandToolCard(
  workflow: ExistingThreadWorkflow,
  stores: ToolEventStores,
  turnId: string,
  tool: ToolEvent,
) {
  const k = `${turnId}:${tool.callId}`;
  stores.expandedTools.set(k, true);
  if (tool.detailsOmitted) {
    const current = stores.toolDetails.peek(k);
    if (!current || current.kind === "error") {
      requestToolBodyDetail(workflow, stores, turnId, tool);
    }
  }
  if (tool.category === "fileEdit" && tool.status === "completed") {
    const currentDiff = stores.toolDiffs.peek(k);
    if (!currentDiff) {
      requestToolDiffDetail(workflow, stores, turnId, tool);
    }
  }
}

export function ToolEventCard(props: ToolEventCardProps) {
  const key = () => `${props.turnId}:${props.tool.callId}`;
  const requestBodyDetail = () =>
    requestToolBodyDetail(props.workflow, props.stores, props.turnId, props.tool);
  const requestToolDiff = () =>
    requestToolDiffDetail(props.workflow, props.stores, props.turnId, props.tool);

  const toggleExpand = () => {
    const k = key();
    const next = !(props.stores.expandedTools.peek(k) ?? false);
    if (!next) {
      props.stores.expandedTools.set(k, false);
      return;
    }
    expandToolCard(props.workflow, props.stores, props.turnId, props.tool);
  };

  return (
    <View
      testID={`tool.card.${props.tool.callId}`}
      style={{ width: "100%" }}
    >
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const k = key();
        const expanded = Boolean(props.stores.expandedTools.get(k));
        const detailState = props.stores.toolDetails.get(k);
        const diffState = props.stores.toolDiffs.get(k);
        const resolvedTool =
          detailState?.kind === "ready" ? toolEvent(detailState.value) : props.tool;
        const status = toolStatusPresentation(resolvedTool);
        const target = toolPrimaryTarget(resolvedTool);
        const verb = toolVerbLabel(resolvedTool);
        const duration = formatDurationMs(resolvedTool.durationMs);
        const showDuration =
          Boolean(duration) &&
          (expanded || (typeof resolvedTool.durationMs === "number" && resolvedTool.durationMs >= 1000));
        const icon = categoryIcon(resolvedTool.category, resolvedTool.toolName);

        // Plan 卡片：独立清晰层级，直接呈现步骤列表。
        if (resolvedTool.category === "plan") {
          const steps = extractPlanSteps(resolvedTool);
          return (
            <View
              testID={`tool.plan.${resolvedTool.callId}`}
              style={{
                ...l2CardStyle(scheme, { expanded }),
                padding: tokens.spacing.sm,
                gap: tokens.spacing.xs,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                  <Icon icon={ListChecks} size={14} class={iconClassFor(scheme, "default")} />
                  <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
                    {tr("Plan updated")}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Badge variant={status.variant}>{status.label}</Badge>
                  <Button
                    variant="ghost"
                    size="xs"
                    expandable
                    expanded={expanded}
                    testID={`tool.toggle.${resolvedTool.callId}`}
                    onPress={toggleExpand}
                  >
                    <Icon
                      icon={expanded ? ChevronDown : ChevronRight}
                      size={13}
                      class={iconClassFor(scheme, "muted")}
                    />
                    {expanded ? tr("Hide") : tr("Details")}
                  </Button>
                </View>
              </View>
              {steps.length > 0 ? (
                <View style={{ gap: 4, paddingLeft: 4 }}>
                  {steps.map((step, i) => (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Badge
                        variant={
                          step.status === "completed" || step.status === "done"
                            ? "success"
                            : step.status === "in_progress" || step.status === "inProgress"
                              ? "info"
                              : "outline"
                        }
                      >
                        {`${i + 1}`}
                      </Badge>
                      <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: palette.text }}>
                        {step.label}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : (
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                  {target || tr("Execution plan updated")}
                </Text>
              )}
              {expanded ? (
                <ToolBodyContent
                  turnId={props.turnId}
                  tool={resolvedTool}
                  detailState={detailState}
                  diffState={diffState}
                  workflow={props.workflow}
                  stores={props.stores}
                  copyFeedback={props.copyFeedback}
                  onCopy={props.onCopy}
                  onRetryBody={() => requestBodyDetail()}
                  onRetryDiff={() => requestToolDiff()}
                />
              ) : null}
            </View>
          );
        }

        // Subagent 卡片：独立行，清晰呈现子代理名称/任务与状态。
        if (resolvedTool.category === "subagent") {
          const agentLabel =
            typeof resolvedTool.arguments.role === "string"
              ? resolvedTool.arguments.role
              : typeof resolvedTool.arguments.name === "string"
                ? resolvedTool.arguments.name
                : resolvedTool.toolName;
          const taskText =
            typeof resolvedTool.arguments.task === "string"
              ? resolvedTool.arguments.task
              : typeof resolvedTool.arguments.prompt === "string"
                ? resolvedTool.arguments.prompt
                : target;
          return (
            <View
              testID={`tool.subagent.${resolvedTool.callId}`}
              style={{
                ...l2CardStyle(scheme, { expanded }),
                padding: tokens.spacing.sm,
                gap: tokens.spacing.xs,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                  <Icon icon={Bot} size={14} class={iconClassFor(scheme, "default")} />
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {agentLabel}
                  </Text>
                  <Badge variant={status.variant}>{status.label}</Badge>
                  {duration ? (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {duration}
                    </Text>
                  ) : null}
                </View>
                <Button
                  variant="ghost"
                  size="xs"
                  expandable
                  expanded={expanded}
                  testID={`tool.toggle.${resolvedTool.callId}`}
                  onPress={toggleExpand}
                >
                  <Icon
                    icon={expanded ? ChevronDown : ChevronRight}
                    size={13}
                    class={iconClassFor(scheme, "muted")}
                  />
                  {expanded ? tr("Hide") : tr("Inspect")}
                </Button>
              </View>
              {taskText ? (
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    color: palette.muted,
                    numberOfLines: expanded ? undefined : 2,
                  }}
                >
                  {taskText}
                </Text>
              ) : null}
              {expanded ? (
                <ToolBodyContent
                  turnId={props.turnId}
                  tool={resolvedTool}
                  detailState={detailState}
                  diffState={diffState}
                  workflow={props.workflow}
                  stores={props.stores}
                  copyFeedback={props.copyFeedback}
                  onCopy={props.onCopy}
                  onRetryBody={() => requestBodyDetail()}
                  onRetryDiff={() => requestToolDiff()}
                />
              ) : null}
            </View>
          );
        }

        // 标准工具行（Option 1A：静息态无边框原生行 -> 展开时晋升为 L2 卡片；成功静默，不暴露 Deferred 内部术语）
        const fileTarget = resolveToolFileTarget(resolvedTool, props.workspaceRoot);
        const toolImages = extractToolMediaImages(resolvedTool, props.turnId);
        const showInlineImages =
          toolImages.length > 0 &&
          resolvedTool.status === "completed" &&
          resolvedTool.success !== false &&
          Boolean(props.previewCache && props.expandedPreviews);
        const isExceptionState =
          status.failed || status.variant === "warning" || status.variant === "secondary";
        const trailingStatus = status.running ? (
          <View class="flex-row items-center gap-1.5">
            <Spinner size="xs" />
            <Text class="text-xs text-muted-foreground">{tr("Running")}</Text>
          </View>
        ) : status.failed ? (
          <Badge variant={status.variant}>
            {resolvedTool.command?.exitCode !== undefined && resolvedTool.command.exitCode !== 0
              ? tr("exit {0}", resolvedTool.command.exitCode)
              : status.label}
          </Badge>
        ) : isExceptionState ? (
          <Badge variant={status.variant}>{status.label}</Badge>
        ) : null;
        const chevronClass = expanded
          ? "text-muted-foreground"
          : "text-muted-foreground/40 group-hover:text-muted-foreground";
        const toggleLabel = expanded ? tr("Collapse {0}", verb) : tr("Expand {0}", verb);

        const rowHeader =
          target && fileTarget && props.onOpenFile ? (
            <View class="w-full flex-row items-center gap-1 rounded-md hover:bg-muted/60">
              <BaseButton
                testID={`tool.toggle.${resolvedTool.callId}`}
                accessibilityLabel={toggleLabel}
                accessibilityState={{ expanded }}
                class="flex-row items-center gap-1.5 rounded-md pl-2 pr-1 py-1 hover:bg-muted/60 focus-visible:border focus-visible:border-ring"
                onPress={toggleExpand}
              >
                <Icon icon={icon} size={14} class={iconClassFor(scheme, "muted")} />
                <Text
                  class={
                    status.failed
                      ? "text-xs font-medium text-destructive"
                      : "text-xs font-medium text-foreground"
                  }
                >
                  {verb}
                </Text>
              </BaseButton>
              <BaseButton
                testID={`tool.file.${resolvedTool.callId}`}
                accessibilityLabel={tr("Open {0} in Files", fileTarget.path)}
                class="flex-1 min-w-0 flex-row items-center rounded px-1 py-1 hover:bg-muted focus-visible:border focus-visible:border-ring"
                onPress={() => props.onOpenFile?.(fileTarget.path, fileTarget.line)}
              >
                <Text class="flex-1 text-xs text-muted-foreground truncate">{target}</Text>
              </BaseButton>
              <BaseButton
                accessibilityLabel={toggleLabel}
                accessibilityState={{ expanded }}
                class="flex-row items-center gap-1.5 rounded-md pl-1 pr-2 py-1 hover:bg-muted/60 focus-visible:border focus-visible:border-ring"
                onPress={toggleExpand}
              >
                {trailingStatus}
                {showDuration ? (
                  <Text class="text-[11px] text-muted-foreground">{duration}</Text>
                ) : null}
                <Icon icon={expanded ? ChevronDown : ChevronRight} size={13} class={chevronClass} />
              </BaseButton>
            </View>
          ) : (
            <BaseButton
              testID={`tool.toggle.${resolvedTool.callId}`}
              accessibilityLabel={toggleLabel}
              accessibilityState={{ expanded }}
              class="w-full flex-row items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-muted/60 focus-visible:border focus-visible:border-ring"
              onPress={toggleExpand}
            >
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <Icon icon={icon} size={14} class={iconClassFor(scheme, "muted")} />
                <Text
                  class={
                    status.failed
                      ? "text-xs font-medium text-destructive"
                      : "text-xs font-medium text-foreground"
                  }
                >
                  {verb}
                </Text>
                {target ? (
                  <Text class="flex-1 text-xs text-muted-foreground truncate">{target}</Text>
                ) : null}
              </View>
              <View class="flex-row items-center gap-1.5">
                {trailingStatus}
                {showDuration ? (
                  <Text class="text-[11px] text-muted-foreground">{duration}</Text>
                ) : null}
                <Icon icon={expanded ? ChevronDown : ChevronRight} size={13} class={chevronClass} />
              </View>
            </BaseButton>
          );

        return (
          <View
            testID={`tool.surface.${resolvedTool.callId}`}
            style={
              expanded
                ? {
                    ...l2CardStyle(scheme, { expanded: true, radius: tokens.radius.sm }),
                    paddingLeft: tokens.spacing.xs,
                    paddingRight: tokens.spacing.xs,
                    paddingTop: 4,
                    paddingBottom: 6,
                    gap: tokens.spacing.xs,
                  }
                : { gap: 4 }
            }
          >
            {rowHeader}

            {resolvedTool.command?.truncated && !expanded ? (
              <Text class="pl-2 text-[11px] text-muted-foreground">
                {tr("Output truncated")}
              </Text>
            ) : null}

            {showInlineImages ? (
              <View testID={`tool.media.${resolvedTool.callId}`} class="w-full pt-1">
                <AttachmentPreviewList
                  rowKey={`tool.${props.turnId}.${resolvedTool.callId}`}
                  items={toolImages}
                  workflow={props.workflow}
                  previewCache={props.previewCache!}
                  expandedPreviews={props.expandedPreviews!}
                  variant="agentMedia"
                  projectId={props.projectId}
                  threadId={props.threadId}
                  workspaceRoot={props.workspaceRoot}
                  onOpenImage={props.onOpenImage}
                  onOpenFile={props.onOpenFile}
                  hostMediaLoader={props.hostMediaLoader}
                  externalFileOps={props.externalFileOps}
                />
              </View>
            ) : null}

            {expanded ? (
              <View class="px-1">
                <ToolBodyContent
                  turnId={props.turnId}
                  tool={resolvedTool}
                  detailState={detailState}
                  diffState={diffState}
                  workflow={props.workflow}
                  stores={props.stores}
                  copyFeedback={props.copyFeedback}
                  onCopy={props.onCopy}
                  onOpenFile={props.onOpenFile}
                  onRetryBody={() => requestBodyDetail()}
                  onRetryDiff={() => requestToolDiff()}
                />
              </View>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}

function ToolBodyContent(props: {
  turnId: string;
  tool: ToolEvent;
  detailState?: LoadState<TimelineItem>;
  diffState?: LoadState<TurnFileSummary>;
  workflow: ExistingThreadWorkflow;
  stores: ToolEventStores;
  copyFeedback?: CopyFeedbackState | null;
  onCopy?: (key: string, text: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onRetryBody: () => void;
  onRetryDiff: () => void;
}) {
  const scheme = colorScheme();
  const palette = surfacePalette(scheme);
  const notice = calmNoticeColors(scheme);

  // 延迟历史详情加载中 / 错误态
  if (props.detailState?.kind === "loading") {
    return (
      <View
        testID={`tool.loading.${props.tool.callId}`}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 4, paddingBottom: 4 }}
      >
        <Spinner size="xs" />
        <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
          {tr("Loading tool details…")}
        </Text>
      </View>
    );
  }

  if (props.detailState?.kind === "error") {
    return (
      <Alert variant="destructive" testID={`tool.error.${props.tool.callId}`}>
        <AlertTitle>{tr("Could not load tool details · {0}", statusText(props.detailState.code))}</AlertTitle>
        <AlertDescription>{statusText(props.detailState.message)}</AlertDescription>
        <AlertAction>
          <Button variant="outline" size="xs" onPress={props.onRetryBody}>
            <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
            {tr("Retry")}
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  // 命令工具详情
  if (props.tool.category === "command" && props.tool.command) {
    return (
      <CommandDetailsView
        turnId={props.turnId}
        tool={props.tool}
        command={props.tool.command}
        workflow={props.workflow}
        recordCache={props.stores.toolDetails}
        rawOpenStore={props.stores.rawRecords}
        copyFeedback={props.copyFeedback}
        onCopy={props.onCopy}
      />
    );
  }

  // 文件编辑/Diff 工具：优先呈现 Host 验证的 `<DiffView>`，再辅以参数/结果摘要
  if (props.tool.category === "fileEdit") {
    const diff = props.diffState;
    const inlinePatch =
      typeof props.tool.arguments.patch === "string" ? props.tool.arguments.patch : "";
    const resultText = formatToolResultText(props.tool);

    return (
      <View style={{ gap: tokens.spacing.xs, paddingTop: 4 }}>
        {diff?.kind === "loading" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Spinner size="xs" />
            <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
              {tr("Loading file diff…")}
            </Text>
          </View>
        ) : diff?.kind === "error" ? (
          <Alert variant="destructive" testID={`tool.diffError.${props.tool.callId}`}>
            <AlertTitle>{tr("Diff unavailable · {0}", statusText(diff.code))}</AlertTitle>
            <AlertDescription>{statusText(diff.message)}</AlertDescription>
            <AlertAction>
              <Button variant="outline" size="xs" onPress={props.onRetryDiff}>
                {tr("Retry")}
              </Button>
            </AlertAction>
          </Alert>
        ) : diff?.kind === "ready" && diff.value.state === "unavailable" ? (
          <View
            style={{
              borderRadius: tokens.radius.sm,
              borderWidth: 1,
              borderColor: notice.border,
              backgroundColor: notice.bg,
              padding: tokens.spacing.xs,
            }}
          >
            <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
              {diff.value.notice || tr("File diff is unavailable for this tool call.")}
            </Text>
          </View>
        ) : diff?.kind === "ready" && diff.value.state === "available" ? (
          <View style={{ gap: tokens.spacing.xs }}>
            {diff.value.files.map((file, fileIdx) => {
              const patch = changedFileToPatch(file);
              return (
                <View
                  style={{
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: palette.border,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingLeft: tokens.spacing.sm,
                      paddingRight: tokens.spacing.sm,
                      paddingTop: 5,
                      paddingBottom: 5,
                      borderBottomWidth: patch ? 1 : 0,
                      borderColor: palette.border,
                      backgroundColor: palette.surfaceElevated,
                    }}
                  >
                    {props.onOpenFile ? (
                      <BaseButton
                        testID={`tool.diff.file.${props.tool.callId}.${fileIdx}`}
                        accessibilityLabel={tr("Open {0} in Files", file.path)}
                        class="flex-1 flex-row items-center rounded px-1 py-0.5 hover:bg-muted focus-visible:border focus-visible:border-ring"
                        onPress={() => props.onOpenFile?.(file.path)}
                      >
                        <Text class="flex-1 text-xs font-semibold text-foreground truncate">
                          {file.path}
                        </Text>
                      </BaseButton>
                    ) : (
                      <Text
                        style={{
                          flex: 1,
                          fontSize: tokens.typography.micro,
                          fontWeight: "600",
                          color: palette.text,
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {file.path}
                      </Text>
                    )}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Badge variant="outline">{tr("changed")}</Badge>
                      <Text style={{ fontSize: tokens.typography.micro, color: palette.successText }}>
                        {`+${file.additions}`}
                      </Text>
                      <Text style={{ fontSize: tokens.typography.micro, color: palette.warningText }}>
                        {`−${file.deletions}`}
                      </Text>
                    </View>
                  </View>
                  {patch ? (
                    <DiffView
                      testID={`tool.diff.${props.tool.callId}`}
                      accessibilityLabel={tr("Diff for {0}", file.path)}
                      layout="unified"
                      fontSize={tokens.typography.meta}
                      patch={patch}
                      style={{ height: estimateDiffViewHeight(patch, 240) }}
                    />
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : inlinePatch ? (
          <View
            style={{
              borderRadius: tokens.radius.sm,
              borderWidth: 1,
              borderColor: palette.border,
              overflow: "hidden",
            }}
          >
            <DiffView
              testID={`tool.diff.${props.tool.callId}`}
              layout="unified"
              fontSize={tokens.typography.meta}
              patch={inlinePatch}
              style={{ height: estimateDiffViewHeight(inlinePatch, 240) }}
            />
          </View>
        ) : null}

        {resultText ? (
          <Scroll style={{ maxHeight: 140 }}>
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
                {resultText}
              </Text>
            </View>
          </Scroll>
        ) : null}
      </View>
    );
  }

  // 其他工具：结构化参数（围栏代码块交由原生 `<TextView>` 零 JS 语法高亮）+ 限高滚动结果
  const argKeys = Object.keys(props.tool.arguments);
  const resultText = formatToolResultText(props.tool);
  const line = hairlineTokens(scheme);
  const ladder = elevationLadder(scheme);
  const argsCode =
    props.tool.unparsedArguments ?? JSON.stringify(props.tool.arguments, null, 2);
  const argsLang = props.tool.category === "command" ? "bash" : "json";

  return (
    <View style={{ gap: tokens.spacing.xs, paddingTop: 4 }}>
      {argKeys.length > 0 || props.tool.unparsedArguments ? (
        <View
          style={{
            borderRadius: tokens.radius.sm,
            borderCurve: "continuous",
            borderWidth: line.width,
            borderColor: line.resting,
            backgroundColor: ladder.L1,
            padding: tokens.spacing.xs,
            gap: 3,
          }}
        >
          <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
            {tr("Arguments")}
          </Text>
          <Scroll style={{ maxHeight: 160 }}>
            <TextView
              testID={`tool.args.${props.tool.callId}`}
              document={fencedBlockDocument(argsLang, argsCode)}
              selectable
              style={{ width: "100%" }}
              styles={markdownViewStyles(scheme)}
            />
          </Scroll>
        </View>
      ) : null}

      {resultText ? (
        <View
          style={{
            borderRadius: tokens.radius.sm,
            borderCurve: "continuous",
            borderWidth: line.width,
            borderColor: line.resting,
            backgroundColor: ladder.L1,
            padding: tokens.spacing.xs,
            gap: 3,
          }}
        >
          <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
            {tr("Result")}
          </Text>
          <Scroll style={{ maxHeight: 180 }}>
            <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
              {resultText}
            </Text>
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}

export type ReasoningCardProps = {
  rowKey: string;
  summary: readonly string[];
  expandedStore: KeyedStore<boolean>;
};

/** 可折叠思考摘要卡片，仅渲染模型公开返回的 `summary`。 */
export function ReasoningCard(props: ReasoningCardProps) {
  return (
    <View testID={`reasoning.${props.rowKey}`}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const expanded = Boolean(props.expandedStore.get(props.rowKey));
        const lines = props.summary.map((s) => s.trim()).filter(Boolean);
        const preview = lines[0] ?? tr("Reasoning");
        return (
          <View
            style={{
              ...l2CardStyle(scheme, { expanded, radius: tokens.radius.sm }),
              paddingLeft: tokens.spacing.sm,
              paddingRight: tokens.spacing.sm,
              paddingTop: 5,
              paddingBottom: 5,
              gap: 6,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.xs,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon icon={Brain} size={13} class={iconClassFor(scheme, "muted")} />
                <Text
                  style={{
                    flex: 1,
                    fontSize: tokens.typography.meta,
                    color: palette.muted,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {expanded ? tr("Reasoning summary") : preview}
                </Text>
              </View>
              <Button
                variant="ghost"
                size="xs"
                expandable
                expanded={expanded}
                testID={`reasoning.toggle.${props.rowKey}`}
                onPress={() => props.expandedStore.set(props.rowKey, !expanded)}
              >
                <Icon
                  icon={expanded ? ChevronDown : ChevronRight}
                  size={13}
                  class={iconClassFor(scheme, "muted")}
                />
                {expanded ? tr("Hide") : tr("Show")}
              </Button>
            </View>
            {expanded && lines.length > 0 ? (
              <View style={{ gap: 4, paddingLeft: 20, paddingBottom: 2 }}>
                {lines.map((line) => (
                  <Text style={{ fontSize: tokens.typography.meta, lineHeight: 19, color: palette.muted }}>
                    {line}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}
