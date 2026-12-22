import { currentTranslate } from "./errors/currentErrorText.js";
import {
  DelayedVisible,
  Skeleton,
  TitleTooltip,
  DisclosureRoot,
  DisclosurePanel,
  Button,
} from "@areal/ui-web";
import {
  ActivityRow,
  ActivityRowButton,
  ActivityRowChevron,
  ActivityRowHint,
  ActivityRowStatus,
  ActivityRowText,
  ImageDisclosure,
} from "@areal/harness-ui/compositions";
import { recordItems } from "./data-shapes.js";
import { errorText } from "./errors/errorCopy.js";
import { useI18n } from "./i18n/IntlProvider.js";
// Adapted from ZCode ToolSummaryRow / ToolLayout; Codex reference guides presentation.
// Core owns all outcomes.
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import "@areal/harness-ui/conversation.css";
import {
  agentName,
  agentTask,
  childThreadStatus,
  spawnedAgent,
  type ChildAgentRowStatus,
} from "./AgentIdentity.js";
import { ActivityIcon } from "./ActivityIcon.js";
import {
  agentSettlementRecords,
  planUpdateSummary,
  toolActionText,
  toolPresentation,
} from "./conversationPresentation.js";
import { PlanUpdateCard } from "./PlanUpdateCard.js";
import { CommandDetails } from "./CommandDetails.js";
import { ToolCallDuration } from "./ToolCallDuration.js";
import { verifiedFileReceipts } from "./TurnFileSummary.js";
import { DiffViewer } from "./features/code/ConfiguredDiffViewer.js";
import { MessageActions } from "./MessageActions.js";
import { SentAttachment } from "./MessageAttachment.js";
import type { Action, Data } from "./services.js";
import {
  isStaleTurnResourceError,
  turnResourceCache,
  type TurnResourceKey,
} from "./messages/turnResourceCache.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import {
  objectAuthorityId,
  usePendingDisclosureReveal,
  useTurnRevealStore,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";

type ToolReviewPayload = {
  itemId: string;
  diff?: string;
  file?: {
    path: string;
    additions: number;
    deletions: number;
    beforeText: string;
    afterText: string;
  };
  error?: string;
};
/** 文件和目录只显示末段名称；完整路径放在悬停提示里。 */
function fileName(path: string): string {
  return path.replace(/\/+$/, "").split("/").at(-1) || path;
}

const FILE_TOOLS = new Set([
  "edit_files",
  "fs_create",
  "fs_write",
  "fs_apply_patch",
  "fs_apply_patches",
  "fs_read",
]);

const EDIT_FILE_STATUS_LABEL: Record<string, string> = {
  APPLIED: "已应用",
  FAILED: "失败",
  NOT_RUN: "未执行",
  UNKNOWN: "状态待确认",
};

function formatEditFilesArgs(args: Data | null): { heading: string; argsText: string } {
  const files = recordItems(args?.files);
  const paths = files
    .map((file) => (typeof file.path === "string" ? file.path.trim() : ""))
    .filter(Boolean);
  const heading =
    paths.length === 1
      ? paths[0]
      : paths.length > 1
        ? `批量文件编辑（${paths.length} 个文件）`
        : "edit_files";
  if (!files.length) {
    return { heading, argsText: JSON.stringify(args, null, 2) };
  }
  const sections = files.map((file, index) => {
    const path =
      typeof file.path === "string" && file.path.trim() ? file.path : `文件 #${index + 1}`;
    if (typeof file.text === "string") {
      return `=== ${path}（新建）===\n${file.text}`;
    }
    const patches = recordItems(file.patches);
    if (patches.length > 0) {
      const body = patches
        .map((patch, patchIndex) => {
          const oldText = typeof patch.oldText === "string" ? patch.oldText : "";
          const newText = typeof patch.newText === "string" ? patch.newText : "";
          return `[补丁 ${patchIndex + 1}]\n--- 原文 ---\n${oldText}\n+++ 新文 +++\n${newText}`;
        })
        .join("\n\n");
      return `=== ${path}（${patches.length} 处补丁）===\n${body}`;
    }
    return `=== ${path} ===\n${JSON.stringify(file, null, 2)}`;
  });
  return { heading, argsText: sections.join("\n\n") };
}

function formatEditFilesResult(rawResult: string, running: boolean): string {
  if (!rawResult) return running ? "等待工具输出…" : "无文本输出";
  try {
    const parsed = JSON.parse(rawResult);
    if (!parsed || typeof parsed !== "object") return rawResult;
    const lines: string[] = [];
    if (parsed.error && typeof parsed.error === "object") {
      const code = typeof parsed.error.code === "string" ? parsed.error.code : "ERROR";
      // raw-error-ok: 仅用于展开后的工具原始记录面板，替代原样输出转义 JSON 回执
      const message = typeof parsed.error.message === "string" ? parsed.error.message : "";
      lines.push(message ? `${code}: ${message}` : code);
    }
    const files = recordItems(parsed.files);
    for (const file of files) {
      const path = typeof file.path === "string" && file.path ? file.path : `#${file.index ?? "?"}`;
      const status =
        typeof file.status === "string"
          ? (EDIT_FILE_STATUS_LABEL[file.status] ?? currentTranslate("errors.unknownStatus"))
          : "未知";
      const err = file.receipt?.data?.error;
      // raw-error-ok: 仅用于展开后的工具原始记录面板，呈现逐文件原始失败回执
      const errDetail = err && typeof err === "object" ? err.message : undefined;
      const reason =
        err && typeof err === "object"
          ? [err.code, errDetail].filter((v) => typeof v === "string" && v).join(": ")
          : "";
      lines.push(reason ? `${status} · ${path}（${reason}）` : `${status} · ${path}`);
    }
    if (lines.length > 0) return lines.join("\n");
  } catch {
    // 非 JSON 回执保持原始文本展示。
  }
  return rawResult;
}

/** 文件类工具展开时展示可读代码与摘要回执，避免直接把转义 JSON 和内部字段摊给用户。 */
function formatFileToolRecord(
  item: Data,
  running: boolean,
): { heading: string; argsText: string; resultText: string } | null {
  if (!FILE_TOOLS.has(item.tool)) return null;
  const args = item.arguments && typeof item.arguments === "object" ? item.arguments : null;
  const rawResult = recordItems(item.contentItems)
    .map((c: Data) => c.text ?? "")
    .join("\n");
  if (item.tool === "edit_files") {
    const { heading, argsText } = formatEditFilesArgs(args);
    return { heading, argsText, resultText: formatEditFilesResult(rawResult, running) };
  }
  const rawPath = typeof args?.path === "string" ? args.path : "";
  const heading = rawPath || item.tool;

  let argsText: string;
  if ((item.tool === "fs_create" || item.tool === "fs_write") && typeof args?.text === "string") {
    argsText = args.text;
  } else if (
    (item.tool === "fs_apply_patch" || item.tool === "fs_apply_patches") &&
    typeof args?.patch === "string"
  ) {
    argsText = args.patch;
  } else if (item.tool === "fs_read" && rawPath) {
    const start = Number.isSafeInteger(args?.startLine) ? args.startLine : null;
    const end = Number.isSafeInteger(args?.endLine) ? args.endLine : null;
    argsText = start != null && end != null ? `${rawPath}（第 ${start}-${end} 行）` : rawPath;
  } else {
    argsText = JSON.stringify(item.arguments, null, 2);
  }

  let resultText = rawResult || (running ? "等待工具输出…" : "无文本输出");
  if (rawResult) {
    try {
      const parsed = JSON.parse(rawResult);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.path === "string" &&
        parsed.path.startsWith("workspace://repo/") &&
        Number.isSafeInteger(parsed.size)
      ) {
        const relPath = parsed.path.slice("workspace://repo/".length);
        if (item.tool === "fs_read" && typeof parsed.text === "string") {
          resultText = parsed.text;
        } else {
          const verb =
            item.tool === "fs_create"
              ? "已创建"
              : item.tool === "fs_write"
                ? "已写入"
                : item.tool === "fs_read"
                  ? "已读取"
                  : "已更新";
          resultText = `${verb} ${relPath}（${parsed.size} 字节）`;
        }
      }
    } catch {
      // 非 JSON 回执保持原始文本展示。
    }
  }
  return { heading, argsText, resultText };
}

export function ToolEvent({
  item,
  onFile,
  onAgent,
  agents,
  agentTaskOf,
  agentStatusOf,
  turnId,
  readTurnReview,
  action,
  projectId,
  threadId,
  onLoadDetails,
  detailsLoading,
  detailsError,
  mediaGeneration,
}: {
  onLoadDetails?: () => Promise<void>;
  detailsLoading?: boolean;
  detailsError?: string;
  mediaGeneration?: string;
  /** Accepted for host compatibility; running rows stay static (CONV-STATUS-01). */
  animate?: boolean;
  item: Data;
  onAgent?: (id: string) => void;
  agents?: Data;
  agentTaskOf?: (id: string) => string | undefined;
  agentStatusOf?: (id: string) => ChildAgentRowStatus | undefined;
  onFile?: (path: string) => void;
  turnId?: string;
  readTurnReview?: (turnId: string, itemId?: string) => Promise<Data>;
  action?: Action;
  projectId?: string;
  threadId?: string;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const readingKey = JSON.stringify([projectId, threadId, turnId, item.id, "tool"]);
  const ownerKey =
    scope.ownerKey ??
    (projectId && threadId ? JSON.stringify([projectId, threadId]) : "tool-event");
  const revealStore = useTurnRevealStore(ownerKey);
  const [persistedOpen, setPersistedOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `tool-open:${readingKey}`,
    () => readingDisclosure(readingKey) ?? false,
    store,
  );
  const reveal = usePendingDisclosureReveal({
    revealStore,
    turnId: turnId ?? scope.turnId ?? "",
    itemId: String(item.id ?? ""),
    handledKey: `tool-reveal:${readingKey}`,
    viewId: scope.viewId,
    ownerKey,
    uiStateStore: store,
  });
  const open = persistedOpen || reveal.pending;
  const [hasOpened, setHasOpened] = useState(open);
  useEffect(() => {
    if (open && !hasOpened) setHasOpened(true);
  }, [open, hasOpened]);
  useEffect(() => {
    if (!reveal.pending) return;
    reveal.markHandled();
    rememberDisclosure(readingKey, true);
    setPersistedOpen(true);
    setHasOpened(true);
  }, [reveal.pending, reveal.version, readingKey, setPersistedOpen]);

  const detailsCacheKey = useMemo<TurnResourceKey>(
    () => ({
      connectionId: scope.connectionId ?? objectAuthorityId(action ?? onLoadDetails),
      projectId,
      sourceThreadId: item.historySource?.threadId ?? threadId ?? "",
      resourceKind: "tool-details",
      generation: mediaGeneration ?? scope.generation ?? "",
      turnId: item.historySource?.turnId ?? turnId ?? "",
      itemId: item.historySource?.itemId ?? String(item.id ?? ""),
      identitySig: String(item.id ?? ""),
    }),
    [
      scope.connectionId,
      action,
      onLoadDetails,
      projectId,
      item.historySource?.threadId,
      threadId,
      mediaGeneration,
      scope.generation,
      item.historySource?.turnId,
      turnId,
      item.historySource?.itemId,
      item.id,
    ],
  );
  const [fetching, setFetching] = useState(() => turnResourceCache.isInFlight(detailsCacheKey));
  const [readFailed, setReadFailed] = useState(
    () => turnResourceCache.get(detailsCacheKey)?.status === "error",
  );
  const loader = useRef(onLoadDetails);
  loader.current = onLoadDetails;
  const busy = useRef(false);
  const attempted = useRef(false);
  const pending = !!onLoadDetails;
  useEffect(() => {
    if (!pending) {
      turnResourceCache.delete(detailsCacheKey);
      setReadFailed(false);
      setFetching(false);
    }
  }, [pending, detailsCacheKey]);
  const requestDetails = useCallback(
    async (forceRefresh = false) => {
      if (busy.current || !loader.current) return;
      if (!forceRefresh) {
        const cached = turnResourceCache.get(detailsCacheKey);
        if (cached?.status === "error") {
          setReadFailed(true);
          return;
        }
      }
      busy.current = true;
      setFetching(true);
      setReadFailed(false);
      try {
        await turnResourceCache.fetch<true>(
          detailsCacheKey,
          async () => {
            await loader.current?.();
            return true;
          },
          { forceRefresh },
        );
      } catch (cause) {
        if (!isStaleTurnResourceError(cause)) {
          setReadFailed(true);
        }
      } finally {
        busy.current = false;
        setFetching(false);
      }
    },
    [detailsCacheKey],
  );
  useEffect(() => {
    if (!open || !pending) {
      attempted.current = false;
      return;
    }
    if (attempted.current) return;
    attempted.current = true;
    void requestDetails(false);
  }, [open, pending, requestDetails]);
  const toggle = () => {
    const next = !open;
    setHasOpened(true);
    rememberDisclosure(readingKey, next);
    setPersistedOpen(next);
  };
  const [imageError, setImageError] = useState("");
  const [diffOpen, setDiffOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `tool-diff:${readingKey}`,
    false,
    store,
  );
  const [commandExpanded, setCommandExpanded] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `tool-command:${readingKey}`,
    false,
    store,
  );
  const [imageDisclosureOpen, setImageDisclosureOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `tool-image:${readingKey}`,
    false,
    store,
  );
  const recordId = useId();
  const diffId = useId();
  const view = toolPresentation(item);
  const planSummary = useMemo(() => planUpdateSummary(item), [item]);
  const childId = onAgent && spawnedAgent(item);
  const child = childId && agents?.[childId];
  const ownedChild =
    child?.id === childId && child?.parentThreadId === threadId ? child : undefined;
  const childTitle = ownedChild?.preview || agentTask(item) || (childId ? agentName(childId) : "");
  const ownedStatus = childThreadStatus(ownedChild);
  const settledStatus = childId ? agentStatusOf?.(childId) : undefined;
  const spawnStatus =
    ownedStatus === "inProgress" ? "inProgress" : (settledStatus ?? ownedStatus ?? "started");
  // The accepted spawn proves the child started; its finish is a separate event (agentSettlements).
  const settlements = onAgent ? agentSettlementRecords(item) : [];
  const settledTitle = (id: string) => {
    const known = agents?.[id];
    return (
      (known?.id === id && known?.parentThreadId === threadId && known?.preview) ||
      agentTaskOf?.(id) ||
      agentName(id)
    );
  };
  const images: Data[] =
    item.status === "completed" && item.success === true
      ? recordItems(item.contentItems).filter(
          (part: Data) =>
            part.type === "arealMedia" && part.modality === "image" && part.media?.uri,
        )
      : [];
  const isCommand = ["run_command", "verify_command", "read_process", "terminate_process"].includes(
    item.tool,
  );
  const file = useMemo(
    () =>
      onFile && !view.failed && !view.running
        ? verifiedFileReceipts([item]).values().next().value
        : undefined,
    [onFile, view.failed, view.running, item],
  );
  const readOnly = item.tool === "fs_read";
  const reviewCacheKey = useMemo<TurnResourceKey | undefined>(
    () =>
      file && !readOnly && turnId && readTurnReview
        ? {
            connectionId: scope.connectionId ?? objectAuthorityId(readTurnReview),
            projectId,
            sourceThreadId: item.historySource?.threadId ?? threadId ?? "",
            resourceKind: "tool-review",
            generation: mediaGeneration ?? scope.generation ?? "",
            turnId: item.historySource?.turnId ?? turnId,
            itemId: item.historySource?.itemId ?? String(item.id ?? ""),
            identitySig: file.path,
          }
        : undefined,
    [
      file,
      readOnly,
      turnId,
      readTurnReview,
      scope.connectionId,
      projectId,
      item.historySource?.threadId,
      threadId,
      mediaGeneration,
      scope.generation,
      item.historySource?.turnId,
      item.historySource?.itemId,
      item.id,
    ],
  );
  const readCachedReview = (): ToolReviewPayload | undefined => {
    if (!reviewCacheKey) return undefined;
    const cached = turnResourceCache.get<ToolReviewPayload>(reviewCacheKey);
    if (!cached) return undefined;
    if (cached.status === "ready") return cached.value;
    return { itemId: item.id, error: cached.errorMessage };
  };
  const [review, setReview] = useState<ToolReviewPayload | undefined>(readCachedReview);
  useEffect(() => {
    if (!file || readOnly || !turnId || !readTurnReview || !reviewCacheKey) {
      setReview(undefined);
      return;
    }
    const cached = readCachedReview();
    if (cached) {
      setReview(cached);
      return;
    }
    setReview(undefined);
    let active = true;
    void turnResourceCache
      .fetch<ToolReviewPayload>(
        reviewCacheKey,
        async () => {
          const result = await readTurnReview(turnId, item.id);
          if (
            result.turnId !== turnId ||
            result.itemId !== item.id ||
            result.scope !== "tool" ||
            typeof result.diff !== "string" ||
            !Array.isArray(result.files) ||
            result.files.length > 1
          )
            throw Error("本次文件比较结果不完整");
          const change = result.files[0];
          if (
            change &&
            (change.path !== file.path ||
              typeof change.beforeText !== "string" ||
              typeof change.afterText !== "string" ||
              !Number.isSafeInteger(change.additions) ||
              change.additions < 0 ||
              !Number.isSafeInteger(change.deletions) ||
              change.deletions < 0)
          )
            throw Error("本次文件版本或行数无法验证");
          return { itemId: item.id, diff: result.diff, file: change };
        },
        { formatError: (cause) => errorText(t, cause) },
      )
      .then((payload) => {
        if (active) setReview(payload);
      })
      .catch((cause) => {
        if (active && !isStaleTurnResourceError(cause)) {
          setReview({
            itemId: item.id,
            error: errorText(t, cause),
          });
        }
      });
    return () => {
      active = false;
    };
  }, [turnId, item.id, file?.path, readOnly, readTurnReview, reviewCacheKey, t]);
  const current = review?.itemId === item.id ? review : undefined;
  const mediaSource = turnId
    ? {
        generation: mediaGeneration,
        turnId: item.historySource?.turnId ?? turnId,
        itemId: item.historySource?.itemId ?? item.id,
        sourceThreadId: item.historySource?.threadId,
      }
    : undefined;
  return (
    <DisclosureRoot
      open={open}
      render={<div className="tool-event" />}
      data-tool-id={item.id}
      data-tool-status={view.status}
    >
      {childId ? (
        <div className="agent-spawn-row agent-event-row group" data-agent-event="started">
          <Button
            variant="inline-link"
            size="none"
            align="start"
            className="min-w-0 flex-1 gap-[var(--spacing-inline)]"
            aria-label={t("chat.agent.openConversation", { id: childId })}
            title={childTitle}
            onClick={() => onAgent?.(childId)}
          >
            <ActivityIcon kind="agent" size={14} className="agent-event-icon" />
            <span className="agent-spawn-title">{childTitle}</span>
            <span className="agent-spawn-status" data-agent-status={spawnStatus}>
              {t("chat.agent.status", { state: spawnStatus })}
            </span>
          </Button>
          <Button
            variant="ghost-subtle"
            size="icon-xs"
            revealOnGroupHover
            className="ml-auto"
            aria-label={t("chat.activity.rawRecord")}
            aria-expanded={open}
            aria-controls={recordId}
            onClick={toggle}
          >
            <ActivityIcon
              kind="chevron"
              size={14}
              className={open ? "tool-chevron open" : "tool-chevron"}
            />
          </Button>
        </div>
      ) : settlements.length ? (
        <div className="agent-event-list">
          {settlements.map(({ threadId: id, status }, index) => (
            <div
              key={id}
              className="agent-spawn-row agent-event-row group"
              data-agent-event="settled"
            >
              <Button
                variant="inline-link"
                size="none"
                align="start"
                className="min-w-0 flex-1 gap-[var(--spacing-inline)]"
                aria-label={t("chat.agent.openConversation", { id })}
                title={settledTitle(id)}
                onClick={() => onAgent?.(id)}
              >
                <ActivityIcon kind="agent" size={14} className="agent-event-icon" />
                <span className="agent-spawn-title">{settledTitle(id)}</span>
                <span className="agent-spawn-status" data-agent-status={status}>
                  {t("chat.agent.status", { state: status })}
                </span>
              </Button>
              {index === 0 && (
                <Button
                  variant="ghost-subtle"
                  size="icon-xs"
                  revealOnGroupHover
                  className="ml-auto"
                  aria-label={t("chat.activity.rawRecord")}
                  aria-expanded={open}
                  aria-controls={recordId}
                  onClick={toggle}
                >
                  <ActivityIcon
                    kind="chevron"
                    size={14}
                    className={open ? "tool-chevron open" : "tool-chevron"}
                  />
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : images.length && action && projectId && threadId ? (
        <ActivityRow variant="image">
          <ImageDisclosure
            label={t("chat.tool.images", { count: images.length })}
            state="available"
            open={imageDisclosureOpen}
            onOpenChange={setImageDisclosureOpen}
          >
            <div className="tool-image-preview">
              {images.map((part) => (
                <SentAttachment
                  mediaSource={mediaSource}
                  key={part.media.uri}
                  onError={setImageError}
                  part={{ type: "image", uri: part.media.uri, name: "工具图片" }}
                  projectId={projectId}
                  threadId={threadId}
                  action={action}
                />
              ))}
            </div>
          </ImageDisclosure>
          <Button
            type="button"
            variant="ghost-subtle"
            size="icon-xs"
            className="ml-auto"
            aria-label={t("chat.activity.rawRecord")}
            aria-expanded={open}
            aria-controls={recordId}
            onClick={toggle}
          >
            <ActivityRowChevron open={open} />
          </Button>
        </ActivityRow>
      ) : planSummary ? (
        <PlanUpdateCard
          summary={planSummary}
          running={view.running}
          rawOpen={open}
          recordId={recordId}
          onToggleRaw={toggle}
        />
      ) : file ? (
        <ActivityRow variant="file" icon={<ActivityIcon kind={readOnly ? "read" : "edit"} />}>
          <span className="areal-activity-row-action">{toolActionText(item, "done", t)}</span>
          <ActivityRowHint hint={file.path}>
            <Button
              variant="inline-link"
              size="none"
              className="block min-w-0 max-w-full truncate"
              aria-label={t("chat.activity.openFile", { path: file.path })}
              onClick={() => onFile?.(file.path)}
            >
              {fileName(file.path)}
            </Button>
          </ActivityRowHint>
          {current && !current.error && (
            <Button
              variant="ghost-subtle"
              size="none"
              className="gap-[calc(var(--spacing-inline)/2)]"
              aria-label="查看本次文件更改"
              aria-expanded={diffOpen}
              aria-controls={diffId}
              onClick={() => setDiffOpen(!diffOpen)}
            >
              <span
                className="tool-file-stats"
                aria-label={`本次新增 ${current.file?.additions ?? 0} 行，删除 ${current.file?.deletions ?? 0} 行`}
              >
                +{current.file?.additions ?? 0} -{current.file?.deletions ?? 0}
              </span>
              <ActivityRowChevron open={diffOpen} />
            </Button>
          )}
          {current?.error && (
            <TitleTooltip title={current.error}>
              <span>
                <ActivityRowStatus>本次改动无法验证</ActivityRowStatus>
              </span>
            </TitleTooltip>
          )}
          <Button
            variant="ghost-subtle"
            size="icon-xs"
            className="shrink-0"
            aria-label={t("chat.activity.rawRecord")}
            title={t("chat.activity.rawRecord")}
            aria-expanded={open}
            aria-controls={recordId}
            onClick={toggle}
          >
            <ActivityRowChevron open={open} />
          </Button>
        </ActivityRow>
      ) : (
        <ActivityRowButton
          type="submit"
          aria-expanded={open}
          onClick={toggle}
          tone={view.failed ? "failed" : undefined}
          icon={<ActivityIcon kind={view.icon} />}
        >
          <ActivityRowText
            action={
              // 终端命令图标已足够表达“已运行”，有可辨识命令文本时省去重复动词以腾出扫描宽度。
              ["run_command", "verify_command"].includes(item.tool) &&
              !!view.displayDetail &&
              !view.running &&
              !view.failureKind
                ? undefined
                : toolActionText(
                    item,
                    // 未进入实际执行的参数/权限拦截与运行中工具行均用原形动词：前者不冒充“已运行”，
                    // 后者保持静态，避免与回合末尾的“正在运行命令…”（CONV-STATUS-01）双行重复。
                    view.running || view.failureKind
                      ? "plain"
                      : view.state === "completed" || view.failed
                        ? "done"
                        : "plain",
                    t,
                  )
            }
            detail={view.path ? fileName(view.path) : (view.displayDetail ?? view.detail)}
            detailHint={view.path ?? (view.detail || undefined)}
            detailMono={view.commandTarget}
          />
          <ActivityRowStatus
            tone={view.failed ? "failed" : undefined}
            hidden={!view.failed && (view.state === "completed" || view.running)}
          >
            {view.failed && view.exitCode != null
              ? t("chat.activity.failedExit", { code: view.exitCode })
              : t("chat.activity.status", { state: view.failureKind ?? view.state })}
          </ActivityRowStatus>
          <ActivityRowChevron open={open} />
        </ActivityRowButton>
      )}
      {view.failureKind === "projectOutputLimit" && (
        <p role="status" className="tool-result tool-failed">
          {t("chat.activity.outputRecovery")}
        </p>
      )}
      {imageError && (
        <p role="status" className="tool-result tool-failed">
          {imageError}
        </p>
      )}
      {file && diffOpen && current && !current.error && (
        <div className="tool-file-diff" id={diffId} role="region" aria-label="本次文件更改">
          <div className="tool-file-diff-header">
            <Button
              variant="inline-link"
              size="none"
              className="block min-w-0 max-w-full truncate"
              aria-label={`打开 ${file.path}`}
              title={file.path}
              onClick={() => onFile?.(file.path)}
            >
              {file.path.split("/").at(-1)}
            </Button>
            <span className="text-diff-added">+{current.file?.additions ?? 0}</span>
            <span className="text-diff-removed">-{current.file?.deletions ?? 0}</span>
            <MessageActions text={current.diff ?? ""} noun="差异" />
          </div>
          {current.file ? (
            <DiffViewer
              oldFile={{ name: file.path, contents: current.file.beforeText }}
              newFile={{ name: file.path, contents: current.file.afterText }}
              disableWorkerPool
              themeType={
                typeof document !== "undefined" &&
                document.documentElement.classList.contains("dark")
                  ? "dark"
                  : "light"
              }
              options={{
                enableLineSelection: false,
                enableGutterUtility: false,
                parseDiffOptions: { context: 1 },
                collapsedContextThreshold: 0,
              }}
            />
          ) : (
            <p className="p-3 text-ui-sm text-foreground-subtle">本次写入没有文本差异</p>
          )}
        </div>
      )}
      <DisclosurePanel
        keepMounted
        render={<div className="conversation-disclosure command-motion-panel" />}
      >
        {(open || hasOpened) &&
          (pending ? (
            <div className="tool-event-body min-h-12" aria-busy={fetching || !!detailsLoading}>
              {detailsError || readFailed ? (
                <div>
                  <p role="alert">{t("chat.history.detailsFailed")}</p>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={fetching || detailsLoading}
                    onClick={() => void requestDetails(true)}
                  >
                    {t("chat.history.retryDetails")}
                  </Button>
                </div>
              ) : (
                <div role="status" aria-label={t("chat.history.loadingDetails")}>
                  <DelayedVisible active={fetching || !!detailsLoading}>
                    <Skeleton className="mb-2 h-3 w-2/3" />
                    <Skeleton className="h-3 w-1/2" />
                  </DelayedVisible>
                  <span className="sr-only">{t("chat.history.loadingDetails")}</span>
                </div>
              )}
            </div>
          ) : isCommand ? (
            <CommandDetails
              item={item}
              expanded={commandExpanded}
              onExpandedChange={setCommandExpanded}
            />
          ) : (
            (() => {
              const fileRecord = formatFileToolRecord(item, view.running);
              return (
                <div
                  className="tool-event-body"
                  id={recordId}
                  role={file ? "region" : undefined}
                  aria-label={file ? "工具原始记录" : undefined}
                >
                  <div className="tool-event-heading tool-record-heading">
                    <span>{fileRecord ? fileRecord.heading : item.tool}</span>
                    <ToolCallDuration item={item} />
                  </div>
                  <pre aria-label="工具参数">
                    {fileRecord ? fileRecord.argsText : JSON.stringify(item.arguments, null, 2)}
                  </pre>
                  <pre aria-label="工具结果">
                    {fileRecord
                      ? fileRecord.resultText
                      : recordItems(item.contentItems)
                          .map((c: Data) => c.text ?? "")
                          .join("\n") || (view.running ? "等待工具输出…" : "无文本输出")}
                  </pre>
                  {!images.length &&
                    action &&
                    projectId &&
                    threadId &&
                    recordItems(item.contentItems)
                      .filter((c: Data) => c.type === "arealMedia" && c.modality === "image")
                      .map((c: Data) => (
                        <SentAttachment
                          mediaSource={mediaSource}
                          key={c.media.uri}
                          part={{ type: "image", uri: c.media.uri, name: "页面截图" }}
                          projectId={projectId}
                          threadId={threadId}
                          action={action}
                        />
                      ))}
                  {item.execution?.exitCode != null && (
                    <small>退出码 {item.execution.exitCode}</small>
                  )}
                </div>
              );
            })()
          ))}
      </DisclosurePanel>
      {open && action && projectId && threadId && item.execution?.resultSnapshot?.uri && (
        <SentAttachment
          mediaSource={mediaSource}
          part={{ type: "file", uri: item.execution.resultSnapshot.uri, name: "原始结果" }}
          projectId={projectId}
          threadId={threadId}
          action={action}
        />
      )}
    </DisclosureRoot>
  );
}
