import { useReadOnly, useLibraryReadOnly } from "./PlatformReadContext.js";
import { memo, useCallback, useMemo, type ComponentProps } from "react";
import { MemoTaskItem as View } from "@areal/ui/compositions";
import { presentError } from "./errors/errorCopy.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { useReducedMotion } from "./settings/applicationPreferences.js";
import type {
  ConversationStageKind,
  ConversationStageToolCategory,
} from "./state/conversationStage.js";
import {
  SidebarDragHandle,
  SidebarDragSurface,
  type SidebarDragSource,
  type SidebarDropResolver,
  type SidebarSurfaceDragProps,
} from "./sidebarDrag.js";

type BaseProps = Omit<
  ComponentProps<typeof View>,
  | "renderSurface"
  | "reducedMotion"
  | "worktreeLabel"
  | "worktreeTitle"
  | "cloudLabel"
  | "cloudTitle"
  | "hasWorktree"
  | "stageText"
  | "stageTone"
>;

export type TaskListItemProps = BaseProps & {
  /** 标量工作树属性（避免每帧传递 worktree 对象破坏 React.memo）。 */
  worktreeBranch?: string;
  worktreeDirectory?: string;
  worktreeState?: string;
  /** 为 true 时在视图层本地化回退标题，避免切换语言时缓存旧中文“新对话”。 */
  isUntitledFallback?: boolean;
  /** 标量语义阶段描述（在视图层按当前语言本地化，零对象引用跨 memo 边界）。 */
  stageKind?: ConversationStageKind;
  stageStepDone?: number;
  stageStepTotal?: number;
  stageToolCategory?: ConversationStageToolCategory;
  stageErrorCode?: string;
  /** 标量拖拽属性（替代每帧新分配 dragProps 对象）。 */
  ownerId?: string;
  dragGroup?: string;
  dragDisabled?: boolean;
  dropTargetId?: string;
  dropPosition?: string;
  onResolveDrop?: SidebarDropResolver;
  /** 兼容历史调用方的打包拖拽属性。 */
  dragProps?: SidebarSurfaceDragProps;
};

export const MemoTaskItem = memo(function TaskListItem({
  dragProps,
  worktree,
  worktreeBranch,
  worktreeDirectory,
  worktreeState,
  isUntitledFallback = false,
  stageKind = "none",
  stageStepDone,
  stageStepTotal,
  stageToolCategory,
  stageErrorCode,
  ownerId,
  dragGroup,
  dragDisabled,
  dropTargetId,
  dropPosition,
  onResolveDrop,
  labels: customLabels,
  title,
  ...props
}: TaskListItemProps) {
  const { t, locale } = useI18n();
  const readOnly = useReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const reducedMotion = useReducedMotion();

  const resolvedTitle = isUntitledFallback ? t("common.navigation.newConversation") : title;
  const stageText = useMemo(() => {
    switch (stageKind) {
      case "none":
        return undefined;
      case "needsYou":
        return t("userState.conversation.needsYou");
      case "approval":
        return t("common.navigation.stage.approval");
      case "question":
        return t("common.navigation.stage.question");
      case "plan":
        return typeof stageStepDone === "number" && typeof stageStepTotal === "number"
          ? t("common.navigation.stage.plan", { done: stageStepDone, total: stageStepTotal })
          : t("userState.conversation.working");
      case "tool": {
        const category = stageToolCategory ?? "tool";
        return t(`common.navigation.stage.tool.${category}`);
      }
      case "working":
        return t("userState.conversation.working");
      case "failed":
        return stageErrorCode
          ? presentError(t, { code: stageErrorCode }).message
          : t("userState.conversation.failed");
    }
  }, [stageKind, stageStepDone, stageStepTotal, stageToolCategory, stageErrorCode, t]);
  const stageTone: "neutral" | "attention" | "error" =
    stageKind === "needsYou" || stageKind === "approval" || stageKind === "question"
      ? "attention"
      : stageKind === "failed"
        ? "error"
        : "neutral";
  const branch = worktreeBranch ?? worktree?.branch;
  const directory = worktreeDirectory ?? worktree?.directory;
  const state = worktreeState ?? worktree?.state;
  const cloud = props.cloud;

  const worktreeName = branch ? t("worktree.threadWorkspace", { branch }) : undefined;
  const worktreeLabel = worktreeName
    ? worktreeName +
      (state
        ? " · " +
          t(
            state === "ready"
              ? "worktree.ready"
              : state === "failed"
                ? "worktree.failed"
                : state === "unknown"
                  ? "worktree.unknown"
                  : state === "cancelled"
                    ? "worktree.cancelled"
                    : state === "cancelling"
                      ? "worktree.cancelling"
                      : "worktree.creating",
          )
        : "")
    : undefined;
  const worktreeTitle = worktreeName
    ? directory
      ? `${worktreeName} · ${directory}`
      : worktreeName
    : undefined;

  const baseLabels = useMemo(
    () => ({
      running: t("userState.conversation.working"),
      attention: t("userState.conversation.needsYou"),
      failed: t("userState.conversation.failed"),
      pin: t("common.navigation.pinTask"),
      unpin: t("common.navigation.unpinTask"),
      archive: t("common.navigation.archiveConfirm"),
      archiveBlockedTooltip: t("common.navigation.archiveRunningBlocked"),
      unarchive: t("common.navigation.unarchive"),
      rename: t("common.navigation.rename"),
      markRead: t("common.navigation.markRead"),
      markUnread: t("common.navigation.markUnread"),
      moveUp: t("common.navigation.moveUp"),
      moveDown: t("common.navigation.moveDown"),
      pinAction: (taskTitle: string, isPinned: boolean) =>
        t(isPinned ? "common.navigation.unpinTaskAction" : "common.navigation.pinTaskAction", {
          title: taskTitle,
        }),
      archiveAction: (taskTitle: string) =>
        t("common.navigation.archiveTaskAction", { title: taskTitle }),
      unarchiveAction: (taskTitle: string) =>
        t("common.navigation.unarchiveTaskAction", { title: taskTitle }),
      moreActions: (taskTitle: string) =>
        t("common.navigation.taskActionsFor", { title: taskTitle }),
    }),
    [locale, t],
  );
  const labels = useMemo(
    () => (customLabels ? { ...baseLabels, ...customLabels } : baseLabels),
    [baseLabels, customLabels],
  );

  const dragSource = useMemo<SidebarDragSource | undefined>(
    () =>
      dragProps?.dragSource ??
      (ownerId && dragGroup
        ? { type: "thread", id: props.id, projectId: ownerId, group: dragGroup }
        : undefined),
    [dragProps?.dragSource, ownerId, dragGroup, props.id],
  );
  const dropTarget = useMemo(
    () =>
      dragProps?.dropTarget ??
      (dropTargetId && onResolveDrop ? { id: dropTargetId, resolve: onResolveDrop } : undefined),
    [dragProps?.dropTarget, dropTargetId, onResolveDrop],
  );
  const effectiveDragId = props.instanceId ?? dragProps?.dragId;
  const effectiveDragDisabled = dragProps?.dragDisabled ?? dragDisabled;

  const renderSurface = useCallback(
    (element: ComponentProps<"li">) => (
      <SidebarDragSurface
        as="li"
        dragId={effectiveDragId}
        dragSource={dragSource}
        dragDisabled={effectiveDragDisabled}
        dropTarget={dropTarget}
        data-sidebar-drop-position={dropPosition}
        {...element}
      />
    ),
    [effectiveDragId, dragSource, effectiveDragDisabled, dropTarget, dropPosition],
  );

  const dragActivator = useMemo(
    () =>
      dragSource && !effectiveDragDisabled ? (
        <SidebarDragHandle label={t("common.navigation.dragToReorder", { title: resolvedTitle })} />
      ) : undefined,
    [dragSource, effectiveDragDisabled, t, resolvedTitle],
  );

  return (
    <View
      {...props}
      title={resolvedTitle}
      labels={labels}
      readOnly={libraryReadOnly || props.readOnly}
      onArchive={readOnly ? undefined : props.onArchive}
      onUnarchive={readOnly ? undefined : props.onUnarchive}
      reducedMotion={reducedMotion}
      hasWorktree={Boolean(branch)}
      worktreeTitle={worktreeTitle}
      worktreeLabel={worktreeLabel}
      cloudTitle={cloud ? t("resources.cloud") : undefined}
      cloudLabel={cloud ? t("resources.cloud") : undefined}
      stageText={stageText}
      stageTone={stageTone}
      dragActivator={dragActivator}
      renderSurface={renderSurface}
    />
  );
});
