import { TitleTooltip } from "../../components/tooltip/tooltip.js";
/* Adapted from ZCode 872ad960 TaskListItem.tsx: original default row markup,
 * title overflow and action geometry. Core supplies state and callbacks. */
import { memo, type ReactNode, type ComponentProps } from "react";
import { ArchiveRestore, Cloud, LoaderIcon, CircleDashed, GitFork } from "lucide-react";
import {
  ArchiveChatIcon as Archive,
  PinChatIcon as Pin,
  MoreOptionsIcon as MoreHorizontal,
} from "../../icons.js";
import { cn } from "../../lib/utils.js";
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
  const pinLabel = labels?.pin ?? "置顶";
  const unpinLabel = labels?.unpin ?? "取消置顶";
  const archiveLabel = labels?.archive ?? "归档";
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
        "group/task-item navigation-task-row relative flex cursor-pointer gap-2 transition-[background-color,border-color,box-shadow] items-center",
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
        <div className="relative flex size-4 shrink-0 items-center justify-center">
          {statePending ? (
            <TitleTooltip title={labels?.statePendingTooltip ?? "打开任务以更新状态"}>
              <span role="img" aria-label={labels?.statePending ?? "状态待更新"}>
                <CircleDashed className="size-3.5 text-foreground-subtle" />
              </span>
            </TitleTooltip>
          ) : running ? (
            <LoaderIcon
              role="img"
              aria-label={labels?.running ?? "运行中"}
              className="size-4 animate-spin motion-reduce:animate-none text-foreground-subtle"
            />
          ) : attention ? (
            <span
              className="size-1.5 rounded-full bg-warning"
              role="img"
              aria-label={labels?.attention ?? "等待处理"}
            />
          ) : failed ? (
            <span
              className="size-1.5 rounded-full bg-status-error"
              role="img"
              aria-label={labels?.failed ?? "出错了"}
            />
          ) : unread ? (
            <span
              className="size-1.5 rounded-full bg-primary"
              role="img"
              aria-label={labels?.unread ?? "未读"}
            />
          ) : pinned ? (
            <Pin className="size-3.5 text-foreground-subtle" />
          ) : archived ? (
            <Archive className="size-3.5 text-foreground-subtle" />
          ) : null}
        </div>
      )}
      <div className="task-row-title flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex flex-1 items-center gap-1.5">
            <TaskTitleOverflowText
              reducedMotion={reducedMotion}
              className="navigation-task-title"
              title={title}
            >
              {title}
            </TaskTitleOverflowText>
          </div>
        </div>
      </div>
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
      {!showWorktree && cloud && (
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
          {/* 运行中仍交给 Core 拒绝并显示原因，不在本地提前禁用或移走；已归档行切换为取消归档。 */}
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
            onArchive && (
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
                onArchive && (
                  <DropdownMenuItem onClick={onArchive} disabled={disabled || archived}>
                    {archiveLabel}
                  </DropdownMenuItem>
                )
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </HoverActions>
      )}
    </li>
  );
  return renderSurface ? renderSurface(surface.props) : surface;
});
