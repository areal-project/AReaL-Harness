import { Scroll, Text, View, colorScheme } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Folder,
  GitCompareArrows,
  Globe,
  Maximize2,
  MessageSquare,
  Minimize2,
  Users,
  X,
} from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import { tr } from "../shared/i18n";
import { iconClassFor } from "../ui-kit/design";

export type RightWorkbenchMode = "files" | "changes" | "browser" | "side" | "swarm";

export const RIGHT_WORKBENCH_WIDTHS = {
  // 主对话达到 520pt 后两侧各留 40pt，工具栏的权限与模型控件仍需约 496pt。
  minChat: 580,
  files: 620,
  changes: 460,
  browser: 460,
  side: 460,
  swarm: 520,
  expanded: 820,
  min: 260,
  max: 960,
} as const;

export function computeRightWorkbenchDefaultWidth(options: {
  mode: RightWorkbenchMode;
  expanded: boolean;
  windowWidth: number;
  swarmWide?: boolean;
  demo?: boolean;
}): number {
  if (options.demo) return 340;
  if (options.mode === "swarm" && options.swarmWide) {
    return Math.max(360, Math.min(RIGHT_WORKBENCH_WIDTHS.max, options.windowWidth - 560));
  }
  if (options.expanded) {
    return Math.max(
      RIGHT_WORKBENCH_WIDTHS.min,
      Math.min(RIGHT_WORKBENCH_WIDTHS.expanded, options.windowWidth - RIGHT_WORKBENCH_WIDTHS.minChat),
    );
  }
  return RIGHT_WORKBENCH_WIDTHS[options.mode];
}

export function computeRightWorkbenchMaxWidth(options: {
  windowWidth: number;
  sidebarWidth: number;
  sidebarVisible: boolean;
}): number {
  return Math.max(
    RIGHT_WORKBENCH_WIDTHS.min,
    Math.min(
      RIGHT_WORKBENCH_WIDTHS.max,
      options.windowWidth -
        (options.sidebarVisible ? options.sidebarWidth : 0) -
        RIGHT_WORKBENCH_WIDTHS.minChat,
    ),
  );
}

export type RightWorkbenchTabBarProps = {
  activeMode: () => RightWorkbenchMode;
  threadVisible: () => boolean;
  hasActiveThread: () => boolean;
  browserDisabled: () => boolean;
  swarmAvailable: () => boolean;
  swarmOpenAskCount: () => number;
  expanded: () => boolean;
  swarmPatchVisible: () => boolean;
  onSelectMode: (mode: RightWorkbenchMode) => void;
  onToggleExpand: () => void;
  onClose: () => void;
};

type TabSpec = {
  id: Exclude<RightWorkbenchMode, "swarm">;
  icon: string;
  label: () => string;
  disabled: (props: RightWorkbenchTabBarProps) => boolean;
};

const CORE_TABS: readonly TabSpec[] = [
  {
    id: "files",
    icon: Folder,
    label: () => tr("Explorer"),
    disabled: (props) => !props.threadVisible(),
  },
  {
    id: "changes",
    icon: GitCompareArrows,
    label: () => tr("Changes"),
    disabled: (props) => !props.threadVisible(),
  },
  {
    id: "browser",
    icon: Globe,
    label: () => tr("Browser"),
    disabled: (props) => props.browserDisabled(),
  },
  {
    id: "side",
    icon: MessageSquare,
    label: () => tr("Side Chat"),
    disabled: (props) => !props.hasActiveThread(),
  },
];

/**
 * 右侧统一工作台顶部单行标签栏（46pt，与主工作区 TitleBar 底线对齐）：
 * 承载 Explorer / Changes / Browser / Side Chat（及协商启用时的 Swarm）切换、加宽与关闭操作。
 */
export function RightWorkbenchTabBar(props: RightWorkbenchTabBarProps) {
  const renderTab = (
    id: RightWorkbenchMode,
    icon: string,
    label: () => string,
    disabled: () => boolean,
    badge?: () => number,
  ) => {
    const selected = () => props.activeMode() === id;
    return (
      <Tab
        testID={"workbench.tab." + id}
        selected={selected()}
        disabled={disabled()}
        accessibilityLabel={label()}
        class="flex-row items-center h-7 px-1.5 gap-1 rounded-(--radius-nav) hover:bg-nav-hover selected:hover:bg-nav-selected-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground"
        onPress={() => props.onSelectMode(id)}
      >
        <Icon
          icon={icon}
          size={13}
          class={iconClassFor(colorScheme(), selected() ? "default" : "muted")}
        />
        <Text
          class={
            selected()
              ? "text-xs font-semibold text-foreground"
              : "text-xs font-medium text-muted-foreground"
          }
        >
          {label()}
        </Text>
        {badge
          ? () => {
              const count = badge();
              if (count <= 0) return null;
              return (
                <View
                  testID={"workbench.tab." + id + ".badge"}
                  class="px-1.5 rounded-full bg-surface-elevated"
                >
                  <Text class="text-[11px] font-semibold text-warning">{String(count)}</Text>
                </View>
              );
            }
          : null}
      </Tab>
    );
  };

  return (
    <View
      testID="workbench.tabbar"
      class="h-[46px] flex-row items-center px-2 gap-1.5 border-b border-border bg-surface"
    >
      <Scroll
        horizontal
        scrollbar={false}
        class="flex-1 min-w-0"
        contentClass="flex-row items-center"
      >
        <Tabs
          orientation="horizontal"
          accessibilityLabel={tr("Right workbench")}
          class="flex-row items-center gap-0.5"
          indicatorClass="inset-y-0 rounded-(--radius-nav) bg-nav-selected"
        >
          {CORE_TABS.map((item) =>
            renderTab(item.id, item.icon, item.label, () => item.disabled(props)),
          )}
          {() =>
            props.swarmAvailable()
              ? renderTab(
                  "swarm",
                  Users,
                  () => "Swarm",
                  () => false,
                  props.swarmOpenAskCount,
                )
              : null
          }
        </Tabs>
      </Scroll>
      <View class="flex-row items-center gap-0.5">
        {() => props.swarmPatchVisible() ? null : (
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            class="w-7 h-7"
            testID="workbench.expand"
            selected={props.expanded()}
            accessibilityLabel={
              props.expanded() ? tr("Restore workbench width") : tr("Expand workbench")
            }
            tooltip={
              <Tooltip>
                {props.expanded() ? tr("Restore workbench width") : tr("Expand workbench")}
              </Tooltip>
            }
            onPress={props.onToggleExpand}
          >
            <Icon
              icon={props.expanded() ? Minimize2 : Maximize2}
              size={13}
              class={iconClassFor(colorScheme(), props.expanded() ? "default" : "muted")}
            />
          </Button>
        )}
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          class="w-7 h-7"
          testID="workbench.close"
          accessibilityLabel={tr("Close workbench")}
          tooltip={<Tooltip>{tr("Close workbench")}</Tooltip>}
          onPress={props.onClose}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>
    </View>
  );
}
