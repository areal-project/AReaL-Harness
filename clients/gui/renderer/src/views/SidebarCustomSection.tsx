import { useLibraryReadOnly } from "../PlatformReadContext.js";
import { observeVisibleAnimation } from "@areal/ui";
import { useI18n } from "../i18n/IntlProvider.js";
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { SidebarSectionToggle } from "../app-shell/ApplicationNavigation.js";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { HoverActions } from "../components/ui/hover-actions.js";
import { MoreOptionsIcon } from "../interfaceIcons.js";
import type { Data } from "../services.js";
import { useReducedMotion } from "../settings/applicationPreferences.js";
import { SidebarDragHandle, SidebarDragSurface, type SidebarDropResolver } from "../sidebarDrag.js";
import { type SidebarSection } from "../state/useSidebarNavigation.js";
import { useSidebarActions } from "./SidebarScope.js";

export const SidebarCustomSection = memo(function SidebarCustomSection({
  section,
  memberProjects,
  collapsed,
  archived,
  search,
  dragBusy,
  dropPosition,
  canMoveUp,
  canMoveDown,
  prevSectionId,
  nextAfterSectionId,
  rollupNeedsYou,
  rollupWorking,
  rollupFailed,
  children,
}: {
  section: SidebarSection;
  memberProjects: readonly Data[];
  collapsed: boolean;
  archived: boolean;
  search: string;
  dragBusy: boolean;
  dropPosition: string | undefined;
  canMoveUp: boolean;
  canMoveDown: boolean;
  prevSectionId: string | null;
  nextAfterSectionId: string | null;
  rollupNeedsYou: number;
  rollupWorking: number;
  rollupFailed: number;
  children: ReactNode;
}) {
  const libraryReadOnly = useLibraryReadOnly();
  const reducedMotion = useReducedMotion();
  const { intl, t, locale } = useI18n();
  const activeLocale = intl.locale || locale;
  const actions = useSidebarActions();
  const hasRollup =
    !archived && collapsed && (rollupNeedsYou > 0 || rollupWorking > 0 || rollupFailed > 0);
  const rollupAriaLabel = useMemo(() => {
    if (!hasRollup) return undefined;
    const parts: string[] = [];
    if (rollupNeedsYou > 0) {
      parts.push(t("common.navigation.rollup.needsYou", { count: rollupNeedsYou }));
    }
    if (rollupWorking > 0) {
      parts.push(t("common.navigation.rollup.working", { count: rollupWorking }));
    }
    if (rollupFailed > 0) {
      parts.push(t("common.navigation.rollup.failed", { count: rollupFailed }));
    }
    return parts.join(activeLocale.startsWith("zh") ? "、" : ", ");
  }, [hasRollup, rollupNeedsYou, rollupWorking, rollupFailed, activeLocale, t]);
  const dragSource = useMemo(() => ({ type: "section" as const, id: section.id }), [section.id]);
  const resolveDrop = useCallback<SidebarDropResolver>(
    (source, edge) => actions.resolveSectionDrop(section.id, source, edge),
    [actions, section.id],
  );
  const dropTarget = useMemo(
    () => ({ id: `section:${section.id}`, resolve: resolveDrop }),
    [section.id, resolveDrop],
  );

  return (
    <section className="project-group" data-sidebar-section={section.id}>
      <SidebarDragSurface
        className="section-heading sidebar-custom-section-heading"
        data-sidebar-drop-zone={`section:${section.id}`}
        dragSource={dragSource}
        dragDisabled={dragBusy || !!search}
        dropTarget={dropTarget}
        data-sidebar-drop-position={dropPosition}
      >
        <SidebarSectionToggle
          label={section.title}
          ariaLabel={t("common.navigation.customSectionToggle", { section: section.title })}
          controls={`section-projects-${section.id}`}
          expanded={!collapsed}
          onToggle={() => actions.toggleSectionCollapsed(section.id)}
        />
        {hasRollup && (
          <span
            className="project-row-rollup"
            data-testid={`section-rollup-${section.id}`}
            aria-label={rollupAriaLabel}
          >
            {rollupNeedsYou > 0 && (
              <span className="project-row-rollup-item">
                <span
                  ref={observeVisibleAnimation}
                  data-status="needsYou"
                  className={
                    reducedMotion
                      ? "project-row-rollup-dot"
                      : "project-row-rollup-dot areal-visible-pulse"
                  }
                  aria-hidden="true"
                />
                <span>{rollupNeedsYou}</span>
              </span>
            )}
            {rollupWorking > 0 && (
              <span className="project-row-rollup-item">
                <svg
                  ref={observeVisibleAnimation}
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                  className={
                    reducedMotion
                      ? "project-row-rollup-arc"
                      : "project-row-rollup-arc areal-visible-spin"
                  }
                >
                  <path
                    d="M 8 2 A 6 6 0 1 1 2 8"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
                <span>{rollupWorking}</span>
              </span>
            )}
            {rollupFailed > 0 && (
              <span className="project-row-rollup-item">
                <span data-status="failed" className="project-row-rollup-dot" aria-hidden="true" />
                <span>{rollupFailed}</span>
              </span>
            )}
          </span>
        )}
        {!libraryReadOnly && (
          <SidebarDragHandle
            label={t("common.navigation.dragToReorder", { title: section.title })}
          />
        )}
        {!libraryReadOnly && (
          <HoverActions
            className="absolute right-[calc(var(--spacing-inline)/2)] top-1/2 -translate-y-1/2 z-10"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost-subtle"
                    size="icon-xs"
                    className="shrink-0"
                    aria-label={t("common.navigation.sectionActions", {
                      section: section.title,
                    })}
                  >
                    <MoreOptionsIcon className="size-3.5" />
                  </Button>
                }
              />
              <DropdownMenuContent>
                <DropdownMenuItem onClick={() => actions.renameSection(section.id, section.title)}>
                  {t("common.navigation.renameSection")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveUp}
                  onClick={() => prevSectionId && actions.orderSection(section.id, prevSectionId)}
                >
                  {t("common.navigation.moveSectionUp")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveDown}
                  onClick={() => actions.orderSection(section.id, nextAfterSectionId)}
                >
                  {t("common.navigation.moveSectionDown")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => actions.deleteSection(section)}>
                  {t("common.navigation.deleteSection")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </HoverActions>
        )}
      </SidebarDragSurface>
      <div id={`section-projects-${section.id}`} hidden={collapsed}>
        {!collapsed &&
          (memberProjects.length > 0
            ? children
            : !archived && (
                <p className="sidebar-section-empty" data-testid={`section-empty-${section.id}`}>
                  {t("common.navigation.sectionEmptyHint")}
                </p>
              ))}
      </div>
    </section>
  );
});
