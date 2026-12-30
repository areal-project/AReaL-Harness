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
  Plug,
  Users,
  X,
} from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import { tr } from "../shared/i18n";
import { iconClassFor } from "../ui-kit/design";

export type BuiltinRightWorkbenchMode = "files" | "changes" | "browser" | "side" | "swarm";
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
  Users,
};

export const RIGHT_WORKBENCH_WIDTHS = {
  // 三栏并排时为主对话保留 524pt（紧栏 12pt 内边距下输入卡恒 >= 500pt，确保权限与模型控件零重叠），由右侧工作台弹性让位而不挤掉左侧栏。
  minChat: 524,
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
  if (options.mode.startsWith("plugin:")) {
    return RIGHT_WORKBENCH_WIDTHS.side;
  }
  return RIGHT_WORKBENCH_WIDTHS[options.mode as BuiltinRightWorkbenchMode];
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
  browserDisabled: () => boolean;
  swarmAvailable: () => boolean;
  swarmOpenAskCount: () => number;
  expanded: () => boolean;
  swarmPatchVisible: () => boolean;
  panelWidth?: () => number;
  pluginTabs?: readonly RightWorkbenchPluginTabItem[];
  onSelectMode: (mode: RightWorkbenchMode) => void;
  onToggleExpand: () => void;
  onClose: () => void;
};

type TabSpec = {
  id: Exclude<BuiltinRightWorkbenchMode, "swarm">;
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
 * 承载 Explorer / Changes / Browser / Side Chat（及协商启用时的 Swarm）切换、加宽与关闭操作；
 * 窄宽时自动退化为“当前页签带文字 + 其余紧凑图标”或全紧凑图标胶囊，确保所有页签零截断可达。
 */
export function RightWorkbenchTabBar(props: RightWorkbenchTabBarProps) {
  ObserveWorkbenchMode()?.(() => props.activeMode());
  const measuredWidth = signal(0);
  const availableWidth = () => {
    const measured = measuredWidth();
    return measured > 0 ? measured : (props.panelWidth?.() ?? RIGHT_WORKBENCH_WIDTHS.browser);
  };
  const layoutDensity = (): "full" | "compact-full" | "active-only" | "icons-only" => {
    const width = availableWidth() - (props.pluginTabs?.length ?? 0) * 80;
    const hasSwarm = props.swarmAvailable();
    const hasBadge = hasSwarm && props.swarmOpenAskCount() > 0;
    if (hasSwarm) {
      if (width >= 520) return "full";
      if (width >= (hasBadge ? 440 : 415)) return "compact-full";
      if (width >= 295) return "active-only";
      return "icons-only";
    }
    if (width >= 400) return "full";
    if (width >= 340) return "compact-full";
    if (width >= 240) return "active-only";
    return "icons-only";
  };

  const renderTab = (
    id: RightWorkbenchMode,
    icon: string,
    label: () => string,
    disabled: () => boolean,
    badge?: () => number,
  ) => {
    const selected = () => props.activeMode() === id;
    const density = () => layoutDensity();
    const showLabel = () => {
      const mode = density();
      return mode === "full" || mode === "compact-full" || (mode === "active-only" && selected());
    };
    const isTight = () => density() === "compact-full";
    return (
      <Tab
        testID={"workbench.tab." + id}
        selected={selected()}
        disabled={disabled()}
        accessibilityLabel={label()}
        tooltip={showLabel() ? undefined : <Tooltip>{label()}</Tooltip>}
        class={
          showLabel()
            ? isTight()
              ? "flex-row items-center h-7 px-1 gap-1 shrink-0 rounded-(--radius-nav) hover:bg-nav-hover selected:hover:bg-nav-selected-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground"
              : "flex-row items-center h-7 px-1.5 gap-1 shrink-0 rounded-(--radius-nav) hover:bg-nav-hover selected:hover:bg-nav-selected-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground"
            : "flex-row items-center justify-center h-7 w-7 shrink-0 rounded-(--radius-nav) hover:bg-nav-hover selected:hover:bg-nav-selected-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground"
        }
        onPress={() => props.onSelectMode(id)}
      >
        <Icon
          icon={icon}
          size={isTight() ? 12 : 13}
          class={iconClassFor(colorScheme(), selected() ? "default" : "muted")}
        />
        {() =>
          showLabel() ? (
            <Text
              class={
                selected()
                  ? isTight()
                    ? "text-[11px] font-semibold text-foreground"
                    : "text-xs font-semibold text-foreground"
                  : isTight()
                    ? "text-[11px] font-medium text-muted-foreground"
                    : "text-xs font-medium text-muted-foreground"
              }
            >
              {label()}
            </Text>
          ) : null
        }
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
      class="h-[46px] flex-row items-center px-1.5 gap-1 border-b border-border bg-surface"
    >
      <View class="flex-1 min-w-0 flex-row items-center">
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
      <View class="flex-row items-center gap-0.5 shrink-0">
        {() => props.swarmPatchVisible() ? null : (
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            class="w-6 h-6"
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
          class="w-6 h-6"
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
