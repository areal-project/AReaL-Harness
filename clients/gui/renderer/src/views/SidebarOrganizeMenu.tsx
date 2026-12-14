import { useI18n } from "../i18n/IntlProvider.js";
import { memo } from "react";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { ListFilter } from "lucide-react";
import type { Data, Snapshot } from "../services.js";
import {
  type useSidebarNavigation,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";

export const SidebarOrganizeMenu = memo(function SidebarOrganizeMenu({
  libraryReadOnly,
  readOnly,
  archived,
  hiddenProjects,
  libraryProjects,
  sortChats,
  sortProjects,
  sortPinned,
  requestNavigation,
  choose,
  openCreateSection,
  organize,
  restoreHiddenProject,
  toggleArchive,
  onUpgradeHistory,
  getVisibleOrder,
}: {
  libraryReadOnly: boolean;
  readOnly: boolean;
  archived: boolean;
  hiddenProjects: readonly Data[];
  libraryProjects: NonNullable<Snapshot["library"]>["projects"];
  sortChats: string;
  sortProjects: string;
  sortPinned: string;
  requestNavigation: SidebarNavigationProps["requestNavigation"];
  choose: SidebarNavigationProps["choose"];
  openCreateSection: () => void;
  organize: ReturnType<typeof useSidebarNavigation>["organize"];
  restoreHiddenProject: ReturnType<typeof useSidebarNavigation>["restoreHiddenProject"];
  toggleArchive: () => void;
  onUpgradeHistory?: () => void;
  getVisibleOrder: () => string[];
}) {
  const { t } = useI18n();
  const sortValues: Record<"Chats" | "Projects" | "Pinned", string> = {
    Chats: sortChats,
    Projects: sortProjects,
    Pinned: sortPinned,
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost-subtle"
            size="icon-sm"
            aria-label={t("common.navigation.organize")}
            title={t("common.navigation.organize")}
          >
            <ListFilter className="size-4" aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuContent>
        {!libraryReadOnly && (
          <>
            {!readOnly && (
              <DropdownMenuItem onClick={() => void requestNavigation(() => void choose())}>
                {t("chat.newProject")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem data-testid="sidebar-new-section-item" onClick={openCreateSection}>
              {t("common.navigation.newSection")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {(
              [
                ["Chats", "common.navigation.sortChats"],
                ["Projects", "common.navigation.sortProjects"],
                ["Pinned", "common.navigation.sortPinned"],
              ] as const
            ).map(([area, labelKey]) => (
              <DropdownMenuSub key={area}>
                <DropdownMenuSubTrigger>{t(labelKey)}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    value={sortValues[area]}
                    onValueChange={(value) =>
                      void organize({
                        operation: "settings",
                        key: `sidebarSort${area}`,
                        value,
                        order: getVisibleOrder(),
                      })
                    }
                  >
                    {(
                      [
                        ["updated_at", "common.navigation.sortUpdatedAt"],
                        ["priority", "common.navigation.sortPriority"],
                        ["manual", "common.navigation.sortManual"],
                      ] as const
                    ).map(([value, titleKey]) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        {t(titleKey)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ))}
            {hiddenProjects.length > 0 && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="sidebar-hidden-projects-trigger">
                  {t("common.navigation.hiddenProjects", {
                    count: hiddenProjects.length,
                  })}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {hiddenProjects.map((project) => {
                    const projectName =
                      libraryProjects?.[project.id]?.title ||
                      project.root.split("/").pop() ||
                      project.id;
                    return (
                      <DropdownMenuItem
                        key={project.id}
                        onClick={() => void restoreHiddenProject(project.id, projectName)}
                      >
                        {projectName}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void organize({ operation: "markAllRead" })}>
              {t("common.navigation.markAllRead")}
            </DropdownMenuItem>
          </>
        )}
        {!libraryReadOnly && <DropdownMenuSeparator />}
        <DropdownMenuItem data-testid="sidebar-toggle-archive-item" onClick={toggleArchive}>
          {archived ? t("common.navigation.backToActive") : t("common.navigation.viewArchive")}
        </DropdownMenuItem>
        {onUpgradeHistory && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onUpgradeHistory}>{t("upgrade.history")}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
