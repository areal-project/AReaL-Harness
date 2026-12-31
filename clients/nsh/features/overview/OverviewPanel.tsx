import { Scroll, Text, View, colorScheme, signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Activity,
  ArrowRight,
  CalendarClock,
  ChevronRight,
  Folder,
  GitBranch,
  GitCompareArrows,
  Globe,
  MessageSquare,
  Plug,
  Terminal,
  Users,
  X,
} from "nsh-icon-lucide";
import { Button, Tooltip } from "nsh-longbridge";
import { createFeatureI18n } from "../../shared/featureI18n";
import { tr } from "../../shared/i18n";
import { iconClassFor } from "../../ui-kit/design";
import type {
  OverviewBackgroundItem,
  OverviewBackgroundSection,
  OverviewDiffSummary,
  OverviewPresentation,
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
    "{count} files": "{count} 个文件",
    "{count} open": "{count} 个已开",
    "Worktree": "工作树",
  },
});

export type OverviewPanelProps = {
  presentation: () => Exclude<OverviewPresentation, "closed">;
  worktree: () => OverviewWorktreeChip | null;
  diffSummary: () => OverviewDiffSummary;
  terminalTabCount: () => number;
  terminalRunningCount: () => number;
  terminalDisabled: () => boolean;
  browserTabCount: () => number;
  browserDisabled: () => boolean;
  sideDisabled: () => boolean;
  pluginsDisabled: () => boolean;
  scheduledSection: () => OverviewScheduledSection;
  backgroundSection: (expanded: boolean) => OverviewBackgroundSection;
  onOpenChanges: () => void;
  onOpenFiles: () => void;
  onOpenTerminal: () => void;
  onOpenBrowser: () => void;
  onOpenSide: () => void;
  onOpenPlugins: () => void;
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
        <Text class="text-[13px] font-medium text-foreground truncate">{opts.label}</Text>
      </View>
      {opts.trailing ? <View class="flex-row items-center gap-1.5 shrink-0">{opts.trailing}</View> : null}
    </BaseButton>
  );

  const renderCardBody = () => (
    <View
      testID="overview.panel"
      accessibilityLabel={tr("Overview")}
      class={
        props.presentation() === "overlay"
          ? "w-[308px] shrink-0 h-full border-l border-border bg-surface-elevated flex-col min-h-0"
          : "w-[308px] shrink-0 h-full border-l border-border bg-surface flex-col min-h-0"
      }
    >
      <View
        testID="overview.header"
        class="h-10 px-3 flex-row items-center justify-between gap-2 border-b border-border shrink-0"
      >
        <Text class="text-[13px] font-semibold text-foreground">{tr("Overview")}</Text>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          class="w-6 h-6"
          testID="overview.close"
          accessibilityLabel={t("Close overview")}
          tooltip={<Tooltip>{t("Close overview")}</Tooltip>}
          onPress={props.onClose}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      <Scroll class="flex-1 min-h-0">
        <View class="flex-col gap-3 p-3">
          {/* Upper Launcher Card */}
          <View
            testID="overview.launcher"
            class="flex-col gap-1 rounded-lg border border-border bg-card p-1.5"
          >
            {() => {
              const wt = props.worktree();
              if (!wt) return null;
              return (
                <BaseButton
                  testID="overview.worktree"
                  accessibilityLabel={`${t("Worktree")}: ${wt.branchLabel}`}
                  onPress={props.onOpenChanges}
                  class="w-full flex-row items-center justify-between gap-2 px-2.5 py-1.5 mb-0.5 rounded-(--radius-nav) bg-muted hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                >
                  <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                    <Icon icon={GitBranch} size={13} class={iconClassFor(colorScheme(), "default")} />
                    <Text class="text-[12px] font-medium text-foreground truncate">
                      {wt.branchLabel}
                    </Text>
                  </View>
                  <Icon icon={ChevronRight} size={12} class={iconClassFor(colorScheme(), "muted")} />
                </BaseButton>
              );
            }}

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
                      <Text class="text-[11px] font-medium text-success tabular-nums">
                        {`+${stats.additions}`}
                      </Text>
                      <Text class="text-[11px] font-medium text-destructive tabular-nums">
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
                        {t("{count} files", { count: stats.changedFiles })}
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
              label: tr("Files"),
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

            {() =>
              renderLauncherRow({
                testID: "overview.row.plugins",
                icon: Plug,
                label: tr("Plugins"),
                disabled: props.pluginsDisabled(),
                onPress: props.onOpenPlugins,
                trailing: () => (
                  <Icon icon={ChevronRight} size={13} class={iconClassFor(colorScheme(), "muted")} />
                ),
              })
            }
          </View>

          {/* Lower Dynamic Section: Scheduled Tracking (Empty = Completely Hidden) */}
          {() => {
            const section = props.scheduledSection();
            if (!section.visible) return null;
            return (
              <View
                testID="overview.section.schedules"
                class="flex-col gap-1.5 pt-2 border-t border-border"
              >
                <View class="flex-row items-center justify-between gap-2 px-1">
                  <View class="flex-row items-center gap-1.5">
                    <Icon icon={CalendarClock} size={13} class={iconClassFor(colorScheme(), "muted")} />
                    <Text class="text-[12px] font-semibold text-muted-foreground">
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
                      class="w-full flex-col gap-0.5 px-2.5 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                    >
                      <View class="w-full flex-row items-center gap-2">
                        <View
                          testID={`overview.schedule.${item.id}.status.${item.statusKind}`}
                          class={scheduleDotClass(item.statusKind)}
                        />
                        <Text class="flex-1 min-w-0 text-[12.5px] font-medium text-foreground truncate">
                          {item.title}
                        </Text>
                        {item.unread ? <Text class="text-xs text-foreground">{t("Unread")}</Text> : null}
                        {item.completed ? <Text class="text-xs text-muted-foreground">{t("Completed")}</Text> : null}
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
                  class="w-full flex-row items-center justify-between px-2.5 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                >
                  <Text class="text-[12px] font-medium text-muted-foreground">
                    {`${t("All Automations")} →`}
                  </Text>
                  <Icon icon={ArrowRight} size={12} class={iconClassFor(colorScheme(), "muted")} />
                </BaseButton>
              </View>
            );
          }}

          {/* Lower Dynamic Section: Background Tasks & Swarm (Empty = Completely Hidden) */}
          {() => {
            const section = props.backgroundSection(bgExpanded());
            if (!section.visible) return null;
            return (
              <View
                testID="overview.section.background"
                class="flex-col gap-1.5 pt-2 border-t border-border"
              >
                <View class="flex-row items-center justify-between gap-2 px-1">
                  <View class="flex-row items-center gap-1.5">
                    <Icon icon={Activity} size={13} class={iconClassFor(colorScheme(), "muted")} />
                    <Text class="text-[12px] font-semibold text-muted-foreground">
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
                        class="w-full flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                      >
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <View class={backgroundDotClass(item)} />
                          {isSwarm ? (
                            <Icon icon={Users} size={12} class={iconClassFor(colorScheme(), "muted")} />
                          ) : null}
                          <Text class="flex-1 min-w-0 text-[12.5px] font-medium text-foreground truncate">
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
                    class="w-full flex-row items-center justify-between px-2.5 py-1.5 rounded-(--radius-nav) hover:bg-nav-hover focus-visible:border focus-visible:border-foreground"
                  >
                    <Text class="text-[12px] font-medium text-muted-foreground">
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
      </Scroll>
    </View>
  );

  return (
    <>
      {() =>
        props.presentation() === "overlay" ? (
          <View
            testID="overview.overlay"
            class="absolute inset-0 z-30 flex-row justify-end"
          >
            <BaseButton
              testID="overview.backdrop"
              accessibilityLabel={t("Close overview")}
              class="flex-1 h-full bg-dialog-overlay"
              onPress={props.onDismissOverlay}
            />
            {renderCardBody()}
          </View>
        ) : (
          renderCardBody()
        )
      }
    </>
  );
}
