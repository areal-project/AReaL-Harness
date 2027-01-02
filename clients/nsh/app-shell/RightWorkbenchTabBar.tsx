import { Text, View, colorScheme, context, signal } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Bookmark,
  Folder,
  GitCompareArrows,
  Globe,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pin,
  PinOff,
  Plug,
  Terminal,
  Users,
  X,
} from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import { tr } from "../shared/i18n";
import { SUBTLE_COLOR_TRANSITION, iconClassFor } from "../ui-kit/design";

export type BuiltinRightWorkbenchMode = "files" | "changes" | "terminal" | "browser" | "side" | "swarm";
export type RightWorkbenchMode = BuiltinRightWorkbenchMode | `plugin:${string}`;

// The tab can stay mounted while another tab is selected. Commands need the live selection.
export const ObserveWorkbenchMode = context<((mode: () => RightWorkbenchMode) => void) | null>(null);

const PLUGIN_TAB_ICONS: Readonly<Record<string, string>> = {
  Bookmark,
  Folder,
  GitCompareArrows,
  Globe,
  MessageSquare,
  Plug,
  Terminal,
  Users,
};

const RIGHT_WORKBENCH_DEFAULT_WIDTH = 540;

export const RIGHT_WORKBENCH_WIDTHS = {
  // 三栏并排时为主对话保留 524pt（紧栏 12pt 内边距下输入卡恒 >= 500pt，确保权限与模型控件零重叠），由右侧工作台弹性让位而不挤掉左侧栏。
  minChat: 524,
  default: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  files: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  changes: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  terminal: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  browser: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  side: RIGHT_WORKBENCH_DEFAULT_WIDTH,
  swarm: RIGHT_WORKBENCH_DEFAULT_WIDTH,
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
  preferredWidth?: number | null;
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
  if (typeof options.preferredWidth === "number" && Number.isFinite(options.preferredWidth)) {
    return Math.max(
      RIGHT_WORKBENCH_WIDTHS.min,
      Math.min(RIGHT_WORKBENCH_WIDTHS.max, Math.round(options.preferredWidth)),
    );
  }
  return RIGHT_WORKBENCH_WIDTHS.default;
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

export function shouldAutoCollapseRightWorkbench(pinned: boolean): boolean {
  return !pinned;
}

export type RightWorkbenchPluginTabItem = {
  readonly slotKey: `plugin:${string}`;
  readonly iconName?: string;
  readonly label: () => string;
  readonly disabled: () => boolean;
};

export type RightWorkbenchTabBarProps = {
  activeMode: () => RightWorkbenchMode;
  threadVisible: () => boolean;
  hasActiveThread: () => boolean;
  terminalDisabled?: () => boolean;
  terminalRunning?: () => boolean;
  browserDisabled: () => boolean;
  swarmAvailable: () => boolean;
  swarmOpenAskCount: () => number;
  swarmRunning?: () => boolean;
  pinned: () => boolean;
  expanded: () => boolean;
  swarmPatchVisible: () => boolean;
  panelWidth?: () => number;
  pluginTabs?: readonly RightWorkbenchPluginTabItem[];
  onSelectMode: (mode: RightWorkbenchMode) => void;
  onTogglePin: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
};

type TabSpec = {
  id: Exclude<BuiltinRightWorkbenchMode, "swarm">;
  icon: string;
  label: () => string;
  tooltip?: () => string;
  disabled: (props: RightWorkbenchTabBarProps) => boolean;
  runningDot?: (props: RightWorkbenchTabBarProps) => boolean;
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
    id: "terminal",
    icon: Terminal,
    label: () => tr("Terminal"),
    tooltip: () => `${tr("Terminal")} (⌘J)`,
    disabled: (props) =>
      props.terminalDisabled ? props.terminalDisabled() : !props.threadVisible(),
    runningDot: (props) => Boolean(props.terminalRunning?.()),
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
 * 右侧统一工作台顶部单行紧凑图标栏（46pt，与主工作区 TitleBar 底线对齐）：
 * 默认采用 Alma 风格紧凑图标页签（Explorer / Changes / Terminal / Browser / Side Chat / Swarm 及插件页签），
 * 配完整 Tooltip、Terminal / Swarm 运行绿点与待处理徽标，以及右上角 Pin / Expand / Close 三联控制。
 */
export function RightWorkbenchTabBar(props: RightWorkbenchTabBarProps) {
  ObserveWorkbenchMode()?.(() => props.activeMode());
  const measuredWidth = signal(0);
  const availableWidth = () => {
    const measured = measuredWidth();
    return measured > 0 ? measured : (props.panelWidth?.() ?? RIGHT_WORKBENCH_WIDTHS.default);
  };
  const isNarrow = () => availableWidth() < 304;

  const renderTab = (
    id: RightWorkbenchMode,
    icon: string,
    label: () => string,
    disabled: () => boolean,
    badge?: () => number,
    runningDot?: () => boolean,
    tooltipText?: () => string,
  ) => {
    const selected = () => props.activeMode() === id;
    const hasBadge = () => (badge ? badge() > 0 : false);
    const sizeClass = () =>
      hasBadge()
        ? "h-7 px-1 gap-0.5"
        : isNarrow()
          ? "h-7 w-6"
          : "h-7 w-7";
    return (
      <Tab
        testID={"workbench.tab." + id}
        selected={selected()}
        disabled={disabled()}
        accessibilityLabel={label()}
        tooltip={<Tooltip>{tooltipText ? tooltipText() : label()}</Tooltip>}
        class={
          `flex-row items-center justify-center shrink-0 rounded-(--radius-nav) hover:bg-nav-hover selected:hover:bg-nav-selected-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground ${SUBTLE_COLOR_TRANSITION} ` +
          sizeClass()
        }
        onPress={() => props.onSelectMode(id)}
      >
        <View class="relative items-center justify-center w-4 h-4">
          <Icon
            icon={icon}
            size={14}
            class={iconClassFor(colorScheme(), selected() ? "default" : "muted")}
          />
          {runningDot
            ? () =>
                runningDot() ? (
                  <View
                    testID={"workbench.tab." + id + ".running"}
                    class="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-success"
                  />
                ) : null
            : null}
        </View>
        {badge
          ? () => {
              const count = badge();
              if (count <= 0) return null;
              return (
                <View
                  testID={"workbench.tab." + id + ".badge"}
                  class="px-1 rounded-full bg-surface-elevated"
                >
                  <Text class="text-[10px] font-semibold text-warning">{String(count)}</Text>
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
      onLayout={(e) => {
        const next = Math.round(e.bounds.size.width);
        if (next > 0 && next !== measuredWidth()) measuredWidth.set(next);
      }}
      class={
        isNarrow()
          ? "h-[46px] flex-row items-center px-1.5 gap-1 border-b border-border bg-surface"
          : "h-[46px] flex-row items-center px-2 gap-1 border-b border-border bg-surface"
      }
    >
      <View class="flex-1 min-w-0 flex-row items-center">
        <Tabs
          orientation="horizontal"
          accessibilityLabel={tr("Right workbench")}
          class={isNarrow() ? "flex-row items-center gap-0.5" : "flex-row items-center gap-1"}
          indicatorClass={`inset-y-0 rounded-(--radius-nav) bg-nav-selected ${SUBTLE_COLOR_TRANSITION}`}
        >
          {CORE_TABS.map((item) =>
            renderTab(
              item.id,
              item.icon,
              item.label,
              () => item.disabled(props),
              undefined,
              item.runningDot ? () => item.runningDot!(props) : undefined,
              item.tooltip,
            ),
          )}
          {() =>
            props.swarmAvailable()
              ? renderTab(
                  "swarm",
                  Users,
                  () => "Swarm",
                  () => false,
                  props.swarmOpenAskCount,
                  props.swarmRunning,
                )
              : null
          }
          {() =>
            (props.pluginTabs ?? []).map((tab) =>
              renderTab(
                tab.slotKey,
                (tab.iconName && PLUGIN_TAB_ICONS[tab.iconName]) || Plug,
                tab.label,
                tab.disabled,
              ),
            )
          }
        </Tabs>
      </View>
      <View class={isNarrow() ? "flex-row items-center gap-0.5 shrink-0" : "flex-row items-center gap-1 shrink-0"}>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          class={
            props.pinned()
              ? `w-6 h-6 bg-nav-selected hover:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`
              : `w-6 h-6 ${SUBTLE_COLOR_TRANSITION}`
          }
          testID="workbench.action.pin"
          selected={props.pinned()}
          accessibilityLabel={props.pinned() ? tr("Unpin panel") : tr("Pin panel")}
          tooltip={
            <Tooltip>{props.pinned() ? tr("Unpin panel") : tr("Pin panel")}</Tooltip>
          }
          onPress={props.onTogglePin}
        >
          <Icon
            icon={props.pinned() ? PinOff : Pin}
            size={13}
            class={iconClassFor(colorScheme(), props.pinned() ? "default" : "muted")}
          />
        </Button>
        {() => props.swarmPatchVisible() ? null : (
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            class={`w-6 h-6 ${SUBTLE_COLOR_TRANSITION}`}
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
          class={`w-6 h-6 ${SUBTLE_COLOR_TRANSITION}`}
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
