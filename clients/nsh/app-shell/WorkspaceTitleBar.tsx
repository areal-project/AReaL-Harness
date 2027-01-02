import { Text, View, colorScheme } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar, windowState } from "nsh/desktop";
import { Icon } from "nsh-icon";
import { Cloud, Folder, MoreHorizontal, PanelLeft, PanelRight } from "nsh-icon-lucide";
import { Button, DropdownMenu, DropdownMenuItem, DropdownMenuShortcut, Tooltip } from "nsh-longbridge";
import { OverviewTitlebarTrigger, type OverviewTitlebarTriggerProps } from "../features/overview";
import type { Group, Row, Target } from "../features/sidebar/index";
import { tr } from "../shared/i18n";
import { TITLE_BAR_HEIGHT, iconClassFor, workspaceHeaderPaddingLeft } from "../ui-kit/design";
import { surfacePalette } from "../ui-kit/desktopTokens";
import { floatingMaterialStyle } from "../ui-kit/material";

type WorkspaceTitleBarProps = {
  active: () => Target | null;
  activeRowInfo: () => { group: Group; row: Row } | null;
  draftTarget: () => { name: string } | null;
  groups: () => Group[];
  member: (target: Target) => { memberId: string; target: { logicalProjectId?: string } } | null | undefined;
  swarmWide: () => boolean;
  sidebarVisible: () => boolean;
  onExpandSidebar: () => void;
  overviewAvailable: () => boolean;
  overview: OverviewTitlebarTriggerProps;
  isProjectlessEmpty: () => boolean;
  inspectorVisible: () => boolean;
  threadVisible: () => boolean;
  toggleWorkbench: () => void;
  onViewTrajectory: () => void;
  onFind: () => void;
};

export function WorkspaceTitleBar(props: WorkspaceTitleBarProps) {
  const { active, activeRowInfo, draftTarget, groups, sidebarVisible, overviewAvailable,
    isProjectlessEmpty, inspectorVisible, threadVisible, toggleWorkbench } = props;
  return (
    <TitleBar
      testID="workspace.titlebar"
      style={{
        height: TITLE_BAR_HEIGHT,
        borderBottomWidth: active() || draftTarget() ? 1 : 0,
        borderColor: surfacePalette(colorScheme()).border,
        backgroundColor: surfacePalette(colorScheme()).bg,
        paddingLeft: workspaceHeaderPaddingLeft({
          nativeTitleBar: true,
          sidebarVisible: sidebarVisible(),
          windowMode: windowState()?.mode,
          titleBarLeftInset: titleBar()?.left,
        }),
        paddingRight: 12,
        alignItems: "center",
        gap: 8,
      }}
    >
      <View class="flex-1 flex-row items-center gap-2 min-w-0">
        {() =>
          !sidebarVisible() ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              testID="sidebar.expand"
              accessibilityLabel={tr("Show sidebar")}
              tooltip={<Tooltip>{tr("Show sidebar")}</Tooltip>}
              onPress={props.onExpandSidebar}
            >
              <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          ) : null
        }
        {() => {
          const target = active();
          if (!target) return null;
          const info = activeRowInfo();
          const member = !draftTarget() ? props.member(target) : undefined;
          const projectGroup =
            info?.group ??
            (member
              ? groups().find((g) => g.project.projectId === member.target.logicalProjectId)
              : undefined);
          const isCloud = Boolean(projectGroup?.project.alias);
          const title = draftTarget()
            ? tr("New conversation")
            : info?.row.title?.trim() || member?.memberId || tr("New conversation");
          return (
            <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
              <Icon
                icon={isCloud ? Cloud : Folder}
                size={15}
                class={iconClassFor(colorScheme(), "muted")}
              />
              {!props.swarmWide() && (draftTarget()?.name || projectGroup?.name) ? (
                <Text testID="workspace.project" class="text-[13px] text-muted-foreground max-w-[150px] line-clamp-1 text-ellipsis">
                  {draftTarget()?.name ?? projectGroup?.name} /
                </Text>
              ) : null}
              <Text
                testID="workspace.title"
                class="flex-1 text-[14px] font-medium text-foreground line-clamp-1 text-ellipsis"
              >
                {title}
              </Text>
            </View>
          );
        }}
      </View>
      <View
        testID="workspace.toolbar"
        class="flex-row items-center gap-0.5"
      >
        {() =>
          overviewAvailable() ? (
            <OverviewTitlebarTrigger {...props.overview} />
          ) : null
        }
        {() =>
          !isProjectlessEmpty() ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              class="w-7 h-7"
              testID="workbench.toggle"
              accessibilityLabel={tr("Workbench")}
              tooltip={<Tooltip>{`${tr("Workbench")} (⌘⇧B)`}</Tooltip>}
              selected={inspectorVisible()}
              disabled={!threadVisible()}
              onPress={toggleWorkbench}
            >
              <Icon
                icon={PanelRight}
                size={16}
                class={iconClassFor(colorScheme(), inspectorVisible() ? "default" : "muted")}
              />
            </Button>
          ) : null
        }
        <DropdownMenu
          placement="bottom"
          align="end"
          contentStyle={floatingMaterialStyle(colorScheme(), "elevated")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              class="w-7 h-7"
              testID="workspace.more"
              accessibilityLabel={tr("More options")}
              tooltip={<Tooltip>{tr("More")}</Tooltip>}
            >
              <Icon
                icon={MoreHorizontal}
                size={15}
                class={iconClassFor(colorScheme(), "muted")}
              />
            </Button>
          }
        >
          <DropdownMenuItem
            testID="surface.trajectory"
            disabled={!active()}
            labelStyle={{ color: surfacePalette(colorScheme()).text }}
            onSelect={props.onViewTrajectory}
          >
            {tr("View Trajectory")}</DropdownMenuItem>
          <DropdownMenuItem
            testID="workspace.find"
            disabled={!active()}
            labelStyle={{ color: surfacePalette(colorScheme()).text }}
            onSelect={props.onFind}
          >
            {tr("Find in thread")}<DropdownMenuShortcut>⌘F</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenu>
      </View>
    </TitleBar>
  );
}
