import { useI18n } from "../i18n/IntlProvider.js";
import { memo, useCallback } from "react";
import type { Data, Snapshot } from "../services.js";
import { type SidebarDropResolver } from "../sidebarDrag.js";
import type {
  ConversationStageKind,
  ConversationStageToolCategory,
} from "../state/conversationStage.js";
import { formatRelativeTimestamp } from "../state/useMinuteTick.js";
import { authoritativeThreadGroup, type CatalogRow } from "../state/useSidebarNavigation.js";
import { MemoTaskItem } from "../TaskListItem.js";
import { useSidebarActions } from "./SidebarScope.js";
import { computeVisualMoveTargets, selectDisplayedRows } from "./sidebarRows.js";

export type SidebarTaskRowProps = {
  ownerId: string;
  threadId: string;
  instanceId?: string;
  title: string;
  isUntitledFallback: boolean;
  nested: boolean;
  active: boolean;
  pinned: boolean;
  projectless: boolean;
  archived: boolean;
  disabled: boolean;
  running: boolean;
  attention: boolean;
  failed: boolean;
  unread: boolean;
  statePending: boolean;
  cloud: boolean;
  worktreeBranch?: string;
  worktreeDirectory?: string;
  worktreeState?: string;
  stageKind: ConversationStageKind;
  stageStepDone?: number;
  stageStepTotal?: number;
  stageToolCategory?: ConversationStageToolCategory;
  stageErrorCode?: string;
  metaText?: string;
  locale: string;
  groupKey: string;
  rank: number;
  sortIsManual: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  moveUpBefore: string | null;
  moveDownBefore: string | null;
  moveUpExpandTo?: number;
  moveDownExpandTo?: number;
  dragDisabled: boolean;
  dropPosition?: string;
};

export const SidebarTaskRow = memo(function SidebarTaskRow({
  ownerId,
  threadId,
  instanceId,
  title,
  isUntitledFallback,
  nested,
  active,
  pinned,
  projectless,
  archived,
  disabled,
  running,
  attention,
  failed,
  unread,
  statePending,
  cloud,
  worktreeBranch,
  worktreeDirectory,
  worktreeState,
  stageKind,
  stageStepDone,
  stageStepTotal,
  stageToolCategory,
  stageErrorCode,
  metaText,
  groupKey,
  sortIsManual,
  canMoveUp,
  canMoveDown,
  moveUpBefore,
  moveDownBefore,
  moveUpExpandTo,
  moveDownExpandTo,
  dragDisabled,
  dropPosition,
}: SidebarTaskRowProps) {
  const actions = useSidebarActions();
  const { t } = useI18n();

  const onSelect = useCallback(() => {
    actions.selectThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onRename = useCallback(() => {
    actions.renameThread(
      ownerId,
      threadId,
      isUntitledFallback ? t("common.navigation.newConversation") : title,
    );
  }, [actions, ownerId, threadId, isUntitledFallback, title, t]);

  const onPin = useCallback(() => {
    actions.togglePinThread(ownerId, threadId, pinned);
  }, [actions, ownerId, threadId, pinned]);

  const onArchive = useCallback(() => {
    actions.archiveThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onUnarchive = useCallback(() => {
    actions.unarchiveThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onToggleRead = useCallback(() => {
    actions.toggleReadThread(ownerId, threadId, unread);
  }, [actions, ownerId, threadId, unread]);

  const onMoveUp = useCallback(() => {
    actions.moveThread(ownerId, threadId, moveUpBefore, moveUpExpandTo);
  }, [actions, ownerId, threadId, moveUpBefore, moveUpExpandTo]);

  const onMoveDown = useCallback(() => {
    actions.moveThread(ownerId, threadId, moveDownBefore, moveDownExpandTo);
  }, [actions, ownerId, threadId, moveDownBefore, moveDownExpandTo]);

  const onResolveDrop = useCallback<SidebarDropResolver>(
    (source, edge) =>
      actions.resolveThreadDrop(ownerId, threadId, pinned, projectless, source, edge),
    [actions, ownerId, threadId, pinned, projectless],
  );

  return (
    <MemoTaskItem
      id={threadId}
      ownerId={ownerId}
      instanceId={instanceId}
      nested={nested}
      title={title}
      isUntitledFallback={isUntitledFallback}
      worktreeBranch={worktreeBranch}
      worktreeDirectory={worktreeDirectory}
      worktreeState={worktreeState}
      stageKind={stageKind}
      stageStepDone={stageStepDone}
      stageStepTotal={stageStepTotal}
      stageToolCategory={stageToolCategory}
      stageErrorCode={stageErrorCode}
      metaText={metaText}
      cloud={cloud}
      active={active}
      pinned={pinned}
      running={running}
      attention={attention}
      failed={failed}
      unread={unread}
      statePending={statePending}
      archived={archived}
      disabled={disabled}
      dragGroup={groupKey}
      dragDisabled={dragDisabled}
      dropTargetId={`thread:${ownerId}:${threadId}`}
      dropPosition={dropPosition}
      onResolveDrop={onResolveDrop}
      onSelect={onSelect}
      onRename={onRename}
      onPin={onPin}
      onArchive={onArchive}
      onUnarchive={onUnarchive}
      onToggleRead={onToggleRead}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      canMoveUp={sortIsManual && canMoveUp}
      canMoveDown={sortIsManual && canMoveDown}
    />
  );
});

export function renderTaskRows(
  rows: readonly CatalogRow[],
  options: {
    libraryThreads: NonNullable<Snapshot["library"]>["threads"];
    sortIsManual: boolean;
    activeThreadId: string | undefined;
    activeProjectId?: string | undefined;
    locale: string;
    minuteTick: number;
    search: string;
    dragBusy: boolean;
    overKey: string | undefined;
    overPosition: string | undefined;
    limit?: number;
  },
) {
  const {
    libraryThreads,
    sortIsManual,
    activeThreadId,
    activeProjectId,
    locale,
    minuteTick,
    search,
    dragBusy,
    overKey,
    overPosition,
    limit,
  } = options;
  const librarySlice = { threads: libraryThreads };
  const { entries } = selectDisplayedRows(rows, limit, activeThreadId, activeProjectId);
  return entries.map(({ row, fullIndex }) => {
    const ownerId = row.owner.id as string;
    const rowThreadId = row.summary.id as string;
    const key = `${ownerId}:${rowThreadId}`;
    const dropKey = `thread:${key}`;
    const pending = Boolean(
      row.owner.pending?.some((entry: Data) => entry.params?.threadId === rowThreadId),
    );
    const worktree = row.summary.worktree as
      | { branch?: string; directory?: string; state?: string }
      | undefined;
    const { moveUpBefore, moveDownBefore, moveUpExpandTo, moveDownExpandTo } =
      computeVisualMoveTargets(rows, fullIndex, limit);
    const dragGroup = authoritativeThreadGroup(
      ownerId,
      rowThreadId,
      row.pinned,
      Boolean(row.owner.projectless),
      librarySlice,
    );
    const metaText = formatRelativeTimestamp(row.updatedAt, minuteTick, locale) || undefined;
    const isActive =
      activeProjectId !== undefined
        ? activeProjectId === ownerId && activeThreadId === rowThreadId
        : activeThreadId === rowThreadId;
    return (
      <SidebarTaskRow
        key={key}
        ownerId={ownerId}
        threadId={rowThreadId}
        title={row.title}
        isUntitledFallback={Boolean(row.isUntitledFallback)}
        nested={!row.pinned}
        active={isActive}
        pinned={row.pinned}
        projectless={Boolean(row.owner.projectless)}
        archived={Boolean(row.archived)}
        disabled={pending}
        running={row.running}
        attention={row.attention}
        failed={Boolean(row.failed)}
        unread={row.unread}
        statePending={row.statePending}
        cloud={Boolean(row.summary.cloud)}
        worktreeBranch={worktree?.branch}
        worktreeDirectory={worktree?.directory}
        worktreeState={worktree?.state}
        stageKind={row.stageKind ?? "none"}
        stageStepDone={row.stageStepDone}
        stageStepTotal={row.stageStepTotal}
        stageToolCategory={row.stageToolCategory}
        stageErrorCode={row.stageErrorCode}
        metaText={metaText}
        locale={locale}
        groupKey={dragGroup}
        rank={fullIndex}
        sortIsManual={sortIsManual}
        canMoveUp={fullIndex > 0}
        canMoveDown={fullIndex + 1 < rows.length}
        moveUpBefore={moveUpBefore}
        moveDownBefore={moveDownBefore}
        moveUpExpandTo={moveUpExpandTo}
        moveDownExpandTo={moveDownExpandTo}
        dragDisabled={dragBusy || pending || !!search}
        dropPosition={overKey === dropKey ? overPosition : undefined}
      />
    );
  });
}
