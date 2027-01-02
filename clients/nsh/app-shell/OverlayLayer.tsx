import { type JSX, View } from "nsh";
import type { NormalizedScheduleTask } from "../../client-ts/src/schedules/index.ts";
import type { SettingsLocale } from "../components/settings-kit/types";
import type { ReviewFileStats, ReviewTurnSummary } from "../features/diff/Review";
import {
  OverviewPanel, filterContextualSchedules, projectContextualBackgroundTasks,
  resolveOverviewWorktreeChip, shouldShowOverviewAttentionDot, summarizeOverviewDiff,
  type OverviewDiffSummary, type OverviewPanelProps, type OverviewPresentation,
} from "../features/overview";
import { NativeSettingsWindow, type NativeSettingsWindowProps } from "../features/settings";
import type { ShellProjectRow, Target } from "../features/sidebar/index";
import type { DesktopSwarm } from "../features/swarm/desktop";
import { formatScheduleLabel } from "../features/tasks";
import { Notices } from "../ui-kit/Workbench";
import { ManageUnavailableCard, type ManageSurface } from "./ManageUnavailableCard";
import type { RightWorkbenchMode } from "./RightWorkbenchTabBar";
import { windowSettingsBridge } from "./nativeSettings";

// Keep these projections lazy. The title bar reads the attention dot even when the panel is closed.
export function overviewContent(props: {
  active: () => Target | null;
  workspaceProject: () => ShellProjectRow | undefined;
  branchName: () => string | undefined;
  currentOverviewReviewScopeKey: () => string;
  overviewWorkspaceReview: () => (ReviewFileStats & { scopeKey: string }) | null;
  turns: () => readonly ReviewTurnSummary[];
  overviewSchedules: () => NormalizedScheduleTask[];
  settingsLocale: () => SettingsLocale;
  swarm: DesktopSwarm;
  swarmRunning: () => boolean;
  swarmAvailable: () => boolean;
  turnActive: () => boolean;
  terminalSummary: () => { tabCount: number; runningCount: number };
  terminalDisabled: () => boolean;
  browserSummary: () => { tabCount: number };
  overviewOpen: () => boolean;
  overviewPresentation: () => OverviewPresentation;
  anchor: OverviewPanelProps["anchor"];
  openOverviewTool: (mode: RightWorkbenchMode) => void;
  openTerminal: () => void;
  openSwarm: () => void;
  openTasks: (taskId?: string) => void;
  onClose: () => void;
  onDismissOverlay: () => void;
}) {
  const { active, workspaceProject, currentOverviewReviewScopeKey, overviewWorkspaceReview, turns,
    overviewSchedules, settingsLocale, swarm, swarmRunning, terminalSummary, browserSummary,
    overviewOpen, overviewPresentation, openOverviewTool } = props;
  const overviewWorktree = () =>
    resolveOverviewWorktreeChip(
      workspaceProject(),
      props.branchName() ?? swarm.member()?.target.worktreeRef,
    );
  const overviewDiffSummary = (): OverviewDiffSummary => {
    const scopeKey = currentOverviewReviewScopeKey();
    const ws = overviewWorkspaceReview();
    if (ws && scopeKey && ws.scopeKey === scopeKey) {
      return {
        additions: ws.additions,
        deletions: ws.deletions,
        changedFiles: ws.fileCount,
        changedTurns: 0,
      };
    }
    return summarizeOverviewDiff(turns());
  };
  const overviewScheduledSection = () => {
    const target = active();
    const locale = settingsLocale();
    return filterContextualSchedules({
      scheduledTasks: overviewSchedules().map((task) => ({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        sourceThreadId: task.sourceThreadId,
        boundThreadId: task.threadId,
        paused: task.paused,
        healthState: task.healthState,
        cancelled: task.cancelled,
        deleteRequested: task.deleteRequested,
        completionState: task.completionState,
        progressSeq: task.progressSeq,
        readProgressSeq: task.readProgressSeq,
        cadenceLabel: formatScheduleLabel(task, locale),
        activeRunStatus: task.activeRun?.status ?? null,
      })),
      currentProjectId: target?.projectId ?? null,
      currentThreadId: target?.threadId ?? null,
    });
  };
  const overviewBackgroundSection = (expanded: boolean) => {
    const snap = swarm.current();
    const term = terminalSummary();
    return projectContextualBackgroundTasks({
      swarmState: snap
        ? {
            status: snap.status,
            members: snap.members.map((m) => ({
              memberId: m.memberId,
              role: m.role,
              state: m.state,
            })),
            openAsks: snap.openAsks.map((a) => ({
              askId: a.source === "board_ask" ? a.askId : a.interactionId,
              summary: a.summary,
              targetMemberId: a.source === "board_ask" ? a.targetMemberId : a.memberId,
            })),
          }
        : null,
      turnActive: props.turnActive(),
      terminalRunningCount: term.runningCount,
      expanded,
    });
  };
  const showOverviewAttentionDot = () =>
    shouldShowOverviewAttentionDot({
      overviewOpen: overviewOpen(),
      overviewPresentation: overviewPresentation(),
      swarmOpenAsks: swarm.current()?.openAsks.length ?? 0,
      swarmRunning: swarmRunning(),
      contextualSchedulesAttention: overviewScheduledSection().attentionCount,
    });

  const panel: OverviewPanelProps = {
    anchor: props.anchor,
    worktree: overviewWorktree,
    diffSummary: overviewDiffSummary,
    terminalTabCount: () => terminalSummary().tabCount,
    terminalRunningCount: () => terminalSummary().runningCount,
    terminalDisabled: props.terminalDisabled,
    browserTabCount: () => browserSummary().tabCount,
    browserDisabled: () => !active()?.projectId,
    sideDisabled: () => !active(),
    swarmAvailable: props.swarmAvailable,
    swarmActiveCount: () => (swarm.current()?.members ?? []).filter(
      (m) => m.state === "working" || m.state === "starting",
    ).length,
    swarmRunning,
    scheduledSection: overviewScheduledSection,
    backgroundSection: overviewBackgroundSection,
    onOpenChanges: () => openOverviewTool("changes"),
    onOpenFiles: () => openOverviewTool("files"),
    onOpenTerminal: props.openTerminal,
    onOpenBrowser: () => openOverviewTool("browser"),
    onOpenSide: () => openOverviewTool("side"),
    onOpenSwarm: props.openSwarm,
    onInspectSchedule: (taskId) => props.openTasks(taskId),
    onOpenAllSchedules: () => props.openTasks(),
    onClose: props.onClose,
    onDismissOverlay: props.onDismissOverlay,
  };
  return { panel, showOverviewAttentionDot, overviewPresentation };
}

// These three mount points have different owners. Moving a window overlay inside the
// chat slot would remount it when the user navigates to Automations or Trajectory.
export function OverlayLayer(props: {
  demo: boolean;
  surfaces: () => JSX.Element | null;
  overview: ReturnType<typeof overviewContent>;
}) {
  return (
    <>
      {props.surfaces}
      {props.demo ? <Notices /> : null}
      {() => props.demo || props.overview.overviewPresentation() !== "popover"
        ? null : <OverviewPanel {...props.overview.panel} />}
    </>
  );
}

type SettingsBindings = Pick<NativeSettingsWindowProps,
  "appUpdates" | "pluginSections" | "createSettingsSlotContext" | "onAppearanceChange" |
  "onLocaleChange" | "onPickFolder" | "onRefreshShell" | "onModelsChanged" | "onTrySkillInDraft" | "onClose"
> & {
  open: () => boolean;
  host: () => NativeSettingsWindowProps["host"];
  canRestart: () => boolean;
  restartHostWhenIdle: () => void | Promise<void>;
  snapshot: () => NativeSettingsWindowProps["snapshot"];
  appearance: () => NativeSettingsWindowProps["appearance"];
  locale: () => SettingsLocale;
  initialPage: () => NativeSettingsWindowProps["initialPage"];
  readOnly: () => boolean;
};

export function WindowOverlays(props: {
  settings: SettingsBindings;
  unavailable: () => ManageSurface | null;
  onRetry: (surface: ManageSurface) => void;
  onDismiss: () => void;
}) {
  const { settings } = props;
  return (
    <>
      {() => {
        if (!settings.open()) return null;
        const restart = settings.canRestart() ? settings.restartHostWhenIdle : undefined;
        const native = windowSettingsBridge(restart);
        return (
          <NativeSettingsWindow
            host={settings.host()}
            native={native}
            appUpdates={settings.appUpdates}
            onRestartHostWhenIdle={restart ? () => void restart() : undefined}
            snapshot={settings.snapshot()}
            appearance={settings.appearance()}
            locale={settings.locale()}
            initialPage={settings.initialPage()}
            readOnly={settings.readOnly()}
            pluginSections={settings.pluginSections}
            createSettingsSlotContext={settings.createSettingsSlotContext}
            onAppearanceChange={settings.onAppearanceChange}
            onLocaleChange={settings.onLocaleChange}
            onPickFolder={settings.onPickFolder}
            onRefreshShell={settings.onRefreshShell}
            onModelsChanged={settings.onModelsChanged}
            onTrySkillInDraft={settings.onTrySkillInDraft}
            onClose={settings.onClose}
          />
        );
      }}
      {() => {
        const surface = props.unavailable();
        return surface ? (
          <ManageUnavailableCard
            surface={surface}
            onRetry={() => props.onRetry(surface)}
            onDismiss={props.onDismiss}
          />
        ) : null;
      }}
    </>
  );
}

export function WorkspaceWithNotices(props: { panels: JSX.Element; rightOffset: () => number }) {
  return (
    <View class="flex-1">
      {props.panels}
      <Notices topOffset={116} rightOffset={props.rightOffset} />
    </View>
  );
}
