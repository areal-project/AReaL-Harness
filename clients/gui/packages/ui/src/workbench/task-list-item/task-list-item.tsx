import { TitleTooltip } from "../../components/tooltip/tooltip.js";
/* Adapted from ZCode 872ad960 TaskListItem.tsx: original default row markup,
 * title overflow and action geometry. Core supplies state and callbacks. */
import { memo, type ReactNode, type ComponentProps } from "react";
import { ArchiveRestore, Cloud, CircleDashed, GitFork } from "lucide-react";
import {
  ArchiveChatIcon as Archive,
  PinChatIcon as Pin,
  MoreOptionsIcon as MoreHorizontal,
} from "../../icons.js";
import { cn } from "../../lib/utils.js";
import { observeVisibleAnimation } from "../../lib/visible-animation.js";
import { TaskTitleOverflowText } from "../task-title-overflow/task-title-overflow.js";
import { Button } from "../../components/button/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/dropdown-menu/dropdown-menu.js";
import { HoverActions } from "../../components/hover-actions/hover-actions.js";
export type TaskListItemLabels = {
  statePendingTooltip?: string;
  statePending?: string;
  running?: string;
  attention?: string;
  failed?: string;
  unread?: string;
  pin?: string;
  unpin?: string;
  archive?: string;
  archiveBlockedTooltip?: string;
  unarchive?: string;
  rename?: string;
  markRead?: string;
  markUnread?: string;
  moveUp?: string;
  moveDown?: string;
  moreActions?: (title: string) => string;
  pinAction?: (title: string, pinned: boolean) => string;
  archiveAction?: (title: string) => string;
  unarchiveAction?: (title: string) => string;
};

const ACCESSIBLE_ACTION_TITLE_MAX_CHARS = 48;

/** 压缩行内操作按钮的可访问标题，避免长标题或原始 Prompt 膨胀进无障碍树。 */
function compactAccessibleTitle(raw: string, maxChars = ACCESSIBLE_ACTION_TITLE_MAX_CHARS): string {
  const normalized = raw.replace(/`+/g, "").replace(/\s+/g, " ").trim();
  const segments =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? Array.from(
          new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(normalized),
          (segment) => segment.segment,
        )
      : Array.from(normalized);
  if (segments.length <= maxChars) return normalized;
  return `${segments
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`;
}

export const MemoTaskItem = memo(function TaskListItem({
  id,
  title,
  worktree,
  hasWorktree,
  cloud = false,
  active,
  pinned,
  running,
  attention,
  failed = false,
  archived,
  disabled,
  unread = false,
  statePending = false,
  nested = true,
  instanceId,
  renderSurface,
  reducedMotion = false,
  worktreeLabel,
  worktreeTitle,
  cloudLabel,
  cloudTitle,
  stageText,
  stageTone = "neutral",
  metaText,
  metaTitle,
  dragActivator,
  organizationActions,
  readOnly = false,
  labels,
  onSelect,
  onRename,
  onPin,
  onArchive,
  onUnarchive,
  onToggleRead,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
}: {
  id: string;
  title: string;
  worktree?: { branch: string; directory: string; state?: string };
  hasWorktree?: boolean;
  cloud?: boolean;
  active: boolean;
  pinned: boolean;
  running: boolean;
  attention: boolean;
  failed?: boolean;
  archived: boolean;
  disabled: boolean;
  unread?: boolean;
  statePending?: boolean;
  nested?: boolean;
  instanceId?: string;
  renderSurface?: (props: ComponentProps<"li">) => ReactNode;
  reducedMotion?: boolean;
  worktreeLabel?: string;
  worktreeTitle?: string;
  cloudLabel?: string;
  cloudTitle?: string;
  stageText?: string;
  stageTone?: "neutral" | "attention" | "error";
  metaText?: string;
  metaTitle?: string;
  dragActivator?: ReactNode;
  organizationActions?: ReactNode;
  readOnly?: boolean;
  labels?: TaskListItemLabels;
  onSelect: () => void;
  onRename: () => void;
  onPin: () => void;
  onArchive?: () => void;
  onUnarchive?: () => void;
  onToggleRead?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}) {
  const showWorktree = hasWorktree ?? Boolean(worktree);
  const archiveBlocked = running || attention;
  const rowState = attention
    ? "needsYou"
    : running
      ? "working"
      : failed
        ? "failed"
        : unread
          ? "unread"
          : "idle";
  const hasStage = Boolean(stageText);
  const pinLabel = labels?.pin ?? "置顶";
  const unpinLabel = labels?.unpin ?? "取消置顶";
  const archiveLabel = labels?.archive ?? "归档";
  const archiveBlockedTooltip = labels?.archiveBlockedTooltip ?? "任务进行中，完成后可归档";
  const unarchiveLabel = labels?.unarchive ?? "取消归档";
  const renameLabel = labels?.rename ?? "重命名";
  const markReadLabel = labels?.markRead ?? "标为已读";
  const markUnreadLabel = labels?.markUnread ?? "标为未读";
  const moveUpLabel = labels?.moveUp ?? "上移";
  const moveDownLabel = labels?.moveDown ?? "下移";
  const actionTitle = compactAccessibleTitle(title);
  const surface = (
    <li
      data-task-item-key={instanceId ? undefined : id}
      data-thread-id={id}
      data-task-view={nested ? "tree" : "flat"}
      data-testid={`${instanceId ? "recent-task-item" : "task-item"}-${id}`}
      data-state={rowState}
      data-has-stage={hasStage ? "true" : undefined}
      data-unread={unread}
      data-state-pending={statePending}
      tabIndex={0}
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group/task-item navigation-task-row relative flex cursor-pointer gap-2 transition-[background-color,border-color,box-shadow]",
        hasStage ? "items-start" : "items-center",
      )}
    >
      {(nested ||
        pinned ||
        statePending ||
        running ||
        attention ||
        failed ||
        unread ||
        archived) && (
        <div className="task-status-slot relative flex size-4 shrink-0 items-center justify-center">
          {statePending ? (
            <TitleTooltip title={labels?.statePendingTooltip ?? "打开任务以更新状态"}>
              <span role="img" aria-label={labels?.statePending ?? "状态待更新"}>
                <CircleDashed className="size-3.5 text-foreground-subtle" />
              </span>
            </TitleTooltip>
          ) : attention ? (
            <span
              ref={observeVisibleAnimation}
              data-status="needsYou"
              className={cn(
                "task-status-dot task-status-pulse",
                !reducedMotion && "areal-visible-pulse",
              )}
              role="img"
              aria-label={labels?.attention ?? "等待处理"}
            />
          ) : running ? (
            <svg
              ref={observeVisibleAnimation}
              viewBox="0 0 16 16"
              fill="none"
              role="img"
              aria-label={labels?.running ?? "运行中"}
              className={cn("task-status-arc", !reducedMotion && "areal-visible-spin")}
            >
              <path
                d="M 8 2 A 6 6 0 1 1 2 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          ) : failed ? (
            <span
              data-status="failed"
              className="task-status-dot bg-status-error"
              role="img"
              aria-label={labels?.failed ?? "出错了"}
            />
          ) : unread ? (
            <span
              data-status="unread"
              className="task-status-dot bg-brand"
              role="img"
              aria-label={labels?.unread ?? "未读"}
            />
          ) : archived ? (
            <Archive className="size-3.5 text-foreground-subtle" />
          ) : pinned ? (
            <Pin className="size-3 text-foreground-subtle" />
          ) : null}
        </div>
      )}
      <div className="task-row-title flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="relative min-w-0 flex flex-1 items-center">
            <TaskTitleOverflowText
              reducedMotion={reducedMotion}
              className="navigation-task-title"
              title={title}
            >
              {title}
            </TaskTitleOverflowText>
          </div>
          {(showWorktree || cloud) && (
            <span className="task-row-badges">
              {showWorktree && (
                <TitleTooltip title={worktreeTitle}>
                  <span
                    data-testid="task-worktree-badge"
                    className="task-worktree-badge shrink-0 text-foreground-subtle"
                    aria-label={worktreeLabel}
                  >
                    <GitFork className="size-3.5" aria-hidden="true" />
                  </span>
                </TitleTooltip>
              )}
              {cloud && (
                <TitleTooltip title={cloudTitle ?? cloudLabel}>
                  <span
                    data-testid="task-cloud-badge"
                    className="task-cloud-badge shrink-0 text-foreground-subtle"
                    aria-label={cloudLabel}
                  >
                    <Cloud className="size-3.5" aria-hidden="true" />
                  </span>
                </TitleTooltip>
              )}
            </span>
          )}
        </div>
        {stageText && (
          <span
            data-testid="task-stage-subtext"
            data-tone={stageTone}
            className="navigation-task-stage"
          >
            {stageText}
          </span>
        )}
      </div>
      {metaText && (
        <span
          data-testid="task-row-meta"
          className="task-row-meta"
          aria-label={metaTitle ?? metaText}
        >
          {metaText}
        </span>
      )}
      {!readOnly && dragActivator}
      {!readOnly && (
        <HoverActions
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          className="task-row-actions"
        >
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={
              labels?.pinAction
                ? labels.pinAction(actionTitle, pinned)
                : `${pinned ? unpinLabel : pinLabel} ${actionTitle}`
            }
            disabled={disabled}
            onClick={onPin}
          >
            <Pin className="size-4" />
          </Button>
          {/* 运行中或待处理会话隐藏悬停快捷归档并在菜单中禁用说明；已归档行切换为取消归档。 */}
          {archived && onUnarchive ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={
                labels?.unarchiveAction
                  ? labels.unarchiveAction(actionTitle)
                  : `${unarchiveLabel} ${actionTitle}`
              }
              disabled={disabled}
              onClick={onUnarchive}
            >
              <ArchiveRestore className="size-4" />
            </Button>
          ) : (
            onArchive &&
            !archiveBlocked && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={
                  labels?.archiveAction
                    ? labels.archiveAction(actionTitle)
                    : `${archiveLabel} ${actionTitle}`
                }
                disabled={disabled || archived}
                onClick={onArchive}
              >
                <Archive className="size-4" />
              </Button>
            )
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={
                    labels?.moreActions
                      ? labels.moreActions(actionTitle)
                      : `任务操作 ${actionTitle}`
                  }
                >
                  <MoreHorizontal className="size-4" />
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              <DropdownMenuItem onClick={onRename} disabled={disabled}>
                {renameLabel}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onPin} disabled={disabled}>
                {pinned ? unpinLabel : pinLabel}
              </DropdownMenuItem>
              {organizationActions ??
                ((onToggleRead || onMoveUp || onMoveDown) && (
                  <>
                    {onToggleRead && (
                      <DropdownMenuItem onClick={onToggleRead}>
                        {unread ? markReadLabel : markUnreadLabel}
                      </DropdownMenuItem>
                    )}
                    {onMoveUp && (
                      <DropdownMenuItem onClick={onMoveUp} disabled={!canMoveUp}>
                        {moveUpLabel}
                      </DropdownMenuItem>
                    )}
                    {onMoveDown && (
                      <DropdownMenuItem onClick={onMoveDown} disabled={!canMoveDown}>
                        {moveDownLabel}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                  </>
                ))}
              {archived && onUnarchive ? (
                <DropdownMenuItem onClick={onUnarchive} disabled={disabled}>
                  {unarchiveLabel}
                </DropdownMenuItem>
              ) : (
                onArchive &&
                (archiveBlocked ? (
                  <TitleTooltip title={archiveBlockedTooltip}>
                    <span className="block" data-testid="archive-blocked-trigger">
                      <DropdownMenuItem disabled>{archiveLabel}</DropdownMenuItem>
                    </span>
                  </TitleTooltip>
                ) : (
                  <DropdownMenuItem onClick={onArchive} disabled={disabled || archived}>
                    {archiveLabel}
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </HoverActions>
      )}
    </li>
  );
  return renderSurface ? renderSurface(surface.props) : surface;
});
