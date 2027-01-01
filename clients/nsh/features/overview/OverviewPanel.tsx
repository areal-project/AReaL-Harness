import { Overlay, Text, View, cleanup, colorScheme, signal, type ViewRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Activity,
  ArrowRight,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  FileText,
  Folder,
  GitBranch,
  GitCompareArrows,
  Globe,
  MessageSquare,
  Terminal,
  Users,
  X,
} from "nsh-icon-lucide";
import { Button, ScrollArea, Tooltip } from "nsh-longbridge";
import { createFeatureI18n } from "../../shared/featureI18n";
import { tr } from "../../shared/i18n";
import { iconClassFor } from "../../ui-kit/design";
import type {
  OverviewBackgroundItem,
  OverviewBackgroundSection,
  OverviewDiffSummary,
  OverviewScheduleItem,
  OverviewScheduledSection,
  OverviewWorktreeChip,
} from "./model";

const { t } = createFeatureI18n("overview", {
  "zh-CN": {
    "Close overview": "关闭概览",
    "Unread": "未读",
    "Completed": "已完成",
    "Scheduled Tracking": "定时跟踪",
    "All Automations": "全部定时任务",
    "Background Tasks": "后台任务",
    "See all": "查看全部",
    "Show less": "收起",
    "{0} files": "{0} 个文件",
    "{0} active": "{0} 个运行中",
    "Worktree": "工作树",
  },
});

export type OverviewFloatingPillProps = {
  open: () => boolean;
  diffSummary: () => OverviewDiffSummary;
  showAttentionDot: () => boolean;
  onToggle: () => void;
  anchorRef?: (node: ViewRef | undefined) => void;
};

/**
 * Compact, unobtrusive in-conversation floating trigger pill anchored at the top-right
 * of the conversation canvas (`absolute top-3 right-4 z-20`). Shows subtle icon + "Overview",
 * live `+N -M` diff delta when non-zero, and a subtle attention dot when active Swarm or
 * scheduled findings exist while closed.
 */
export function OverviewFloatingPill(props: OverviewFloatingPillProps) {
  cleanup(() => props.anchorRef?.(undefined));
  return (
    <View
      ref={(node) => props.anchorRef?.(node)}
      class="absolute top-3 right-4 z-20"
    >
      <BaseButton
        testID="overview.toggle"
        selected={props.open()}
        accessibilityLabel={tr("Overview")}
        tooltip={<Tooltip>{`${tr("Overview")} (⌘⌥O)`}</Tooltip>}
        onPress={props.onToggle}
        class={
          props.open()
            ? "h-7 px-2.5 flex-row items-center gap-1.5 rounded-full border border-border bg-popover hover:bg-nav-hover focus-visible:border-foreground"
            : "h-7 px-2.5 flex-row items-center gap-1.5 rounded-full border border-border bg-surface-elevated hover:bg-nav-hover focus-visible:border-foreground"
        }
      >
        {() =>
          props.showAttentionDot() ? (
            <View
              testID="overview.toggle.attention"
              class="size-1.5 rounded-full bg-warning shrink-0"
            />
          ) : null
        }
        <Icon
          icon={FileText}
          size={13}
          class={iconClassFor(colorScheme(), props.open() ? "default" : "muted")}
        />
        <Text class="text-[12px] font-medium text-foreground">{tr("Overview")}</Text>
        {() => {
          const stats = props.diffSummary();
          if (stats.additions <= 0 && stats.deletions <= 0) return null;
          return (
            <View testID="overview.toggle.diff" class="flex-row items-center gap-1">
              <Text class="text-[11px] font-semibold text-success tabular-nums">
                {`+${stats.additions}`}
              </Text>
              <Text class="text-[11px] font-semibold text-destructive tabular-nums">
                {`-${stats.deletions}`}
              </Text>
            </View>
          );
        }}
        <Icon
          icon={props.open() ? ChevronUp : ChevronDown}
          size={12}
          class={iconClassFor(colorScheme(), "muted")}
        />
      </BaseButton>
    </View>
  );
}

export type OverviewPanelProps = {
  /** Render as inline card without a full-canvas click-outside backdrop (e.g. unit probes). */
  inline?: boolean;
  anchor?: () => ViewRef | undefined;
  worktree: () => OverviewWorktreeChip | null;
  diffSummary: () => OverviewDiffSummary;
  terminalTabCount: () => number;
  terminalRunningCount: () => number;
  terminalDisabled: () => boolean;
  browserTabCount: () => number;
  browserDisabled: () => boolean;
  sideDisabled: () => boolean;
  swarmAvailable?: () => boolean;
  swarmActiveCount?: () => number;
  swarmRunning?: () => boolean;
  scheduledSection: () => OverviewScheduledSection;
  backgroundSection: (expanded: boolean) => OverviewBackgroundSection;
  onOpenChanges: () => void;
  onOpenFiles: () => void;
  onOpenTerminal: () => void;
  onOpenBrowser: () => void;
  onOpenSide: () => void;
  onOpenSwarm: () => void;
  onInspectSchedule: (taskId: string) => void;
  onOpenAllSchedules: () => void;
  onClose: () => void;
  onDismissOverlay: () => void;
};

function scheduleDotClass(statusKind: OverviewScheduleItem["statusKind"]): string {
  if (statusKind === "running") return "size-1.5 rounded-full bg-success shrink-0";
  if (statusKind === "attention") return "size-1.5 rounded-full bg-warning shrink-0";
  if (statusKind === "paused") return "size-1.5 rounded-full bg-muted-foreground shrink-0";
  return "size-1.5 rounded-full bg-ring shrink-0";
}

function backgroundDotClass(item: OverviewBackgroundItem): string {
  if (item.running) return "size-1.5 rounded-full bg-success shrink-0";
  if (item.attention) return "size-1.5 rounded-full bg-warning shrink-0";
  return "size-1.5 rounded-full bg-muted-foreground shrink-0";
}

export function OverviewPanel(props: OverviewPanelProps) {
  const bgExpanded = signal(false);

  const renderLauncherRow = (opts: {
    testID: string;
    icon: string;
    label: string;
    disabled?: boolean;
    onPress: () => void;
    trailing?: () => ReturnType<typeof View> | null;
  }) => (
    <BaseButton
      testID={opts.testID}
      disabled={opts.disabled}
      accessibilityLabel={opts.label}
      onPress={opts.onPress}
      class="w-full flex-row items-center justify-between gap-2 h-8 px-2.5 rounded-(--radius-nav) hover:bg-nav-hover disabled:opacity-45 focus-visible:border focus-visible:border-foreground"
    >
      <View class="flex-1 min-w-0 flex-row items-center gap-2">
        <Icon icon={opts.icon} size={14} class={iconClassFor(colorScheme(), "muted")} />
        <Text class="text-[12.5px] font-medium text-foreground truncate">{opts.label}</Text>
      </View>
      {opts.trailing ? (
        <View class="flex-row items-center gap-1.5 shrink-0">{opts.trailing}</View>
      ) : null}
    </BaseButton>
  );

  const renderPopoverCard = () => (
    <View
      testID="overview.popover"
      accessibilityLabel={tr("Overview")}
      class="w-[320px] rounded-xl border border-border bg-popover flex-col overflow-hidden"
    >
      <View
        testID="overview.header"
        class="h-10 px-3 flex-row items-center justify-between gap-2 border-b border-border shrink-0"
      >
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <Text class="text-[12.5px] font-semibold text-foreground shrink-0">
            {tr("Overview")}
          </Text>
          {() => {
            const wt = props.worktree();
            if (!wt) return null;
            return (
              <BaseButton
                testID="overview.worktree"
                accessibilityLabel={`${t("Worktree")}: ${wt.branchLabel}`}
                onPress={props.onOpenChanges}
                class="min-w-0 max-w-[172px] flex-row items-center gap-1 px-2 py-0.5 rounded-md bg-muted hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
              >
                <Icon icon={GitBranch} size={11} class={iconClassFor(colorScheme(), "muted")} />
                <Text class="text-[11px] font-medium text-muted-foreground truncate">
                  {wt.branchLabel}
                </Text>
              </BaseButton>
            );
          }}
        </View>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          class="w-6 h-6 shrink-0"
          testID="overview.close"
          accessibilityLabel={t("Close overview")}
          tooltip={<Tooltip>{t("Close overview")}</Tooltip>}
          onPress={props.onClose}
        >
          <Icon icon={X} size={13} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      <ScrollArea class="max-h-[460px]">
        <View class="flex-col gap-2.5 p-2.5">
          {/* Quick 1-click Right Workbench Launchers */}
          <View
            testID="overview.launcher"
            class="flex-col gap-0.5 rounded-lg border border-border bg-card p-1"
          >
            {renderLauncherRow({
              testID: "overview.row.changes",
              icon: GitCompareArrows,
              label: tr("Changes"),
              onPress: props.onOpenChanges,
              trailing: () => {
                const stats = props.diffSummary();
                if (stats.additions > 0 || stats.deletions > 0) {
                  return (
                    <View testID="overview.row.changes.stats" class="flex-row items-center gap-1">
                      <Text class="text-[11px] font-semibold text-success tabular-nums">
                        {`+${stats.additions}`}
                      </Text>
                      <Text class="text-[11px] font-semibold text-destructive tabular-nums">
                        {`-${stats.deletions}`}
                      </Text>
                    </View>
                  );
                }
                if (stats.changedFiles > 0) {
                  return (
                    <View
                      testID="overview.row.changes.stats"
                      class="px-1.5 py-0.5 rounded-full bg-muted"
                    >
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {t("{0} files", stats.changedFiles)}
                      </Text>
                    </View>
                  );
                }
                return null;
              },
            })}

            {renderLauncherRow({
              testID: "overview.row.files",
              icon: Folder,
              label: tr("Explorer"),
              onPress: props.onOpenFiles,
            })}

            {() =>
              renderLauncherRow({
                testID: "overview.row.terminal",
                icon: Terminal,
                label: tr("Terminal"),
                disabled: props.terminalDisabled(),
                onPress: props.onOpenTerminal,
                trailing: () => {
                  const tabCount = props.terminalTabCount();
                  const running = props.terminalRunningCount();
                  if (tabCount <= 0 && running <= 0) return null;
                  return (
                    <View testID="overview.row.terminal.badge" class="flex-row items-center gap-1.5">
                      <View
                        class={
                          running > 0
                            ? "size-1.5 rounded-full bg-success"
                            : "size-1.5 rounded-full bg-muted-foreground"
                        }
                      />
                      {tabCount > 0 ? (
                        <Text class="text-[11px] text-muted-foreground tabular-nums">
                          {String(tabCount)}
                        </Text>
                      ) : null}
                    </View>
                  );
                },
              })
            }

            {() =>
              renderLauncherRow({
                testID: "overview.row.browser",
                icon: Globe,
                label: tr("Browser"),
                disabled: props.browserDisabled(),
                onPress: props.onOpenBrowser,
                trailing: () => {
                  const count = props.browserTabCount();
                  if (count <= 0) return null;
                  return (
                    <View testID="overview.row.browser.badge" class="flex-row items-center gap-1.5">
                      <View class="size-1.5 rounded-full bg-success" />
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {String(count)}
                      </Text>
                    </View>
                  );
                },
              })
            }

            {() =>
              renderLauncherRow({
                testID: "overview.row.side",
                icon: MessageSquare,
                label: tr("Side Chat"),
                disabled: props.sideDisabled(),
                onPress: props.onOpenSide,
              })
            }

            {() => {
              if (!props.swarmAvailable?.()) return null;
              const activeCount = props.swarmActiveCount?.() ?? 0;
              const running = Boolean(props.swarmRunning?.());
              return renderLauncherRow({
                testID: "overview.row.swarm",
                icon: Users,
                label: "Swarm",
                onPress: props.onOpenSwarm,
                trailing: () => {
                  if (!running && activeCount <= 0) return null;
                  return (
                    <View testID="overview.row.swarm.badge" class="flex-row items-center gap-1.5">
                      {running ? <View class="size-1.5 rounded-full bg-success" /> : null}
                      {activeCount > 0 ? (
                        <Text class="text-[11px] text-muted-foreground tabular-nums">
                          {t("{0} active", activeCount)}
                        </Text>
                      ) : null}
                    </View>
                  );
                },
              });
            }}
          </View>

          {/* Dynamic Section: Scheduled Tracking (Empty = Completely Hidden) */}
          {() => {
            const section = props.scheduledSection();
            if (!section.visible) return null;
            return (
              <View
                testID="overview.section.schedules"
                class="flex-col gap-1 pt-2 border-t border-border"
              >
                <View class="flex-row items-center justify-between gap-2 px-1">
                  <View class="flex-row items-center gap-1.5">
                    <Icon icon={CalendarClock} size={12} class={iconClassFor(colorScheme(), "muted")} />
                    <Text class="text-[11px] font-semibold text-muted-foreground">
                      {t("Scheduled Tracking")}
                    </Text>
                  </View>
                  <Text
                    testID="overview.schedules.count"
                    class="text-[11px] text-muted-foreground tabular-nums"
                  >
                    {String(section.totalCount)}
                  </Text>
                </View>

                <View class="flex-col gap-0.5">
                  {section.items.map((item) => (
                    <BaseButton
                      testID={`overview.schedule.${item.id}`}
                      accessibilityLabel={item.title}
                      onPress={() => props.onInspectSchedule(item.id)}
                      class="w-full flex-col gap-0.5 px-2 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                    >
                      <View class="w-full flex-row items-center gap-2">
                        <View
                          testID={`overview.schedule.${item.id}.status.${item.statusKind}`}
                          class={scheduleDotClass(item.statusKind)}
                        />
                        <Text class="flex-1 min-w-0 text-[12px] font-medium text-foreground truncate">
                          {item.title}
                        </Text>
                        {item.unread ? <Text class="text-xs text-foreground">{t("Unread")}</Text> : null}
                        {item.completed ? (
                          <Text class="text-xs text-muted-foreground">{t("Completed")}</Text>
                        ) : null}
                      </View>
                      {item.cadenceLabel ? (
                        <Text class="pl-3.5 text-[11px] text-muted-foreground truncate tabular-nums">
                          {item.cadenceLabel}
                        </Text>
                      ) : null}
                    </BaseButton>
                  ))}
                </View>

                <BaseButton
                  testID="overview.schedules.all"
                  accessibilityLabel={t("All Automations")}
                  onPress={props.onOpenAllSchedules}
                  class="w-full flex-row items-center justify-between px-2 py-1 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                >
                  <Text class="text-[11.5px] font-medium text-muted-foreground">
                    {t("All Automations")}
                  </Text>
                  <Icon icon={ArrowRight} size={12} class={iconClassFor(colorScheme(), "muted")} />
                </BaseButton>
              </View>
            );
          }}

          {/* Dynamic Section: Background Tasks & Swarm (Empty = Completely Hidden) */}
          {() => {
            const section = props.backgroundSection(bgExpanded());
            if (!section.visible) return null;
            return (
              <View
                testID="overview.section.background"
                class="flex-col gap-1 pt-2 border-t border-border"
              >
                <View class="flex-row items-center justify-between gap-2 px-1">
                  <View class="flex-row items-center gap-1.5">
                    <Icon icon={Activity} size={12} class={iconClassFor(colorScheme(), "muted")} />
                    <Text class="text-[11px] font-semibold text-muted-foreground">
                      {t("Background Tasks")}
                    </Text>
                  </View>
                  <Text
                    testID="overview.bg.count"
                    class="text-[11px] text-muted-foreground tabular-nums"
                  >
                    {String(section.totalCount)}
                  </Text>
                </View>

                <View class="flex-col gap-0.5">
                  {section.items.map((item) => {
                    const isSwarm = item.kind === "swarm_member" || item.kind === "swarm_ask";
                    const isTerminal = item.kind === "terminal";
                    return (
                      <BaseButton
                        testID={`overview.bg.${item.id}`}
                        accessibilityLabel={item.title}
                        onPress={() => {
                          if (isSwarm) props.onOpenSwarm();
                          else if (isTerminal) props.onOpenTerminal();
                        }}
                        class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                      >
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <View class={backgroundDotClass(item)} />
                          {isSwarm ? (
                            <Icon icon={Users} size={12} class={iconClassFor(colorScheme(), "muted")} />
                          ) : null}
                          <Text class="flex-1 min-w-0 text-[12px] font-medium text-foreground truncate">
                            {item.title}
                          </Text>
                        </View>
                        <Text class="text-[11px] text-muted-foreground shrink-0">
                          {item.statusLabel}
                        </Text>
                      </BaseButton>
                    );
                  })}
                </View>

                {section.hasMore || (bgExpanded() && section.allItems.length > 4) ? (
                  <BaseButton
                    testID={bgExpanded() ? "overview.bg.showLess" : "overview.bg.seeAll"}
                    accessibilityLabel={bgExpanded() ? t("Show less") : t("See all")}
                    onPress={() => bgExpanded.set(!bgExpanded())}
                    class="w-full flex-row items-center justify-between px-2 py-1 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                  >
                    <Text class="text-[11.5px] font-medium text-muted-foreground">
                      {bgExpanded()
                        ? t("Show less")
                        : `${t("See all")} (${section.totalCount})`}
                    </Text>
                  </BaseButton>
                ) : null}
              </View>
            );
          }}
        </View>
      </ScrollArea>
    </View>
  );

  if (props.inline) {
    return renderPopoverCard();
  }

  const anchorNode = props.anchor?.();
  if (anchorNode) {
    return (
      <Overlay
        testID="overview.overlay"
        anchor={anchorNode}
        placement="bottom"
        align="end"
        offset={8}
        margin={12}
        onPressOutside={props.onDismissOverlay}
        onCancel={props.onClose}
      >
        {renderPopoverCard()}
      </Overlay>
    );
  }

  return (
    <Overlay
      testID="overview.overlay"
      class="top-12 right-4"
      onPressOutside={props.onDismissOverlay}
      onCancel={props.onClose}
    >
      {renderPopoverCard()}
    </Overlay>
  );
}
