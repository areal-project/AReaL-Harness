import { TitleTooltip } from "../../components/tooltip/tooltip.js";
/* Adapted from ZCode 872ad960 TaskListItem.tsx: original default row markup,
 * title overflow and action geometry. Core supplies state and callbacks. */
import { isValidElement, memo, type ReactNode, type ComponentProps } from "react";
import { CircleAlert, Cloud, CircleDashed, GitFork } from "lucide-react";
import { MoreOptionsIcon as MoreHorizontal } from "../../icons.js";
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
      : failed && unread
        ? "failed"
        : unread
          ? "unread"
          : "idle";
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
  const statusDescription = statePending
    ? (labels?.statePendingTooltip ?? "打开任务以更新状态")
    : attention
      ? stageText || labels?.attention || "等待处理"
      : running
        ? stageText || labels?.running || "运行中"
        : failed
          ? stageText || labels?.failed || "回复未完成"
          : unread
            ? (labels?.unread ?? "未读")
            : undefined;
  const rowDescription = [title, statusDescription, metaTitle ?? metaText]
    .filter(Boolean)
    .join("\n");
  const surface = (
    <li
      data-task-item-key={instanceId ? undefined : id}
      data-thread-id={id}
      data-task-view={nested ? "tree" : "flat"}
      data-testid={`${instanceId ? "recent-task-item" : "task-item"}-${id}`}
      data-state={rowState}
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
      className="group/task-item navigation-task-row relative flex cursor-pointer items-center gap-2 transition-[background-color,border-color,box-shadow]"
    >
      <div className="task-row-title flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="relative min-w-0 flex flex-1 items-center">
            <TaskTitleOverflowText reducedMotion={reducedMotion} className="navigation-task-title">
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
      </div>
      <div className="task-status-slot" data-testid="task-status-slot">
        {statePending ? (
          <CircleDashed
            className="size-3.5 text-foreground-subtle"
            role="img"
            aria-label={labels?.statePending ?? "状态待更新"}
          />
        ) : attention ? (
          <span
            data-status="needsYou"
            className="task-status-dot"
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
        ) : failed && unread ? (
          <CircleAlert
            data-status="failed"
            className="task-status-failed"
            role="img"
            aria-label={labels?.failed ?? "回复未完成"}
          />
        ) : unread ? (
          <span
            data-status="unread"
            className="task-status-dot"
            role="img"
            aria-label={labels?.unread ?? "未读"}
          />
        ) : null}
      </div>
      {!readOnly && dragActivator}
      {!readOnly && (
        <HoverActions
          overlay
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          className="task-row-actions"
        >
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
  const row = renderSurface ? renderSurface(surface.props) : surface;
  return isValidElement<{ "aria-label"?: string }>(row) ? (
    <TitleTooltip title={rowDescription}>{row}</TitleTooltip>
  ) : (
    row
  );
});
