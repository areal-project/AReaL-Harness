import { type JSX, View, computed, untracked } from "nsh";
import { ReviewPane, type ReviewFileStats } from "../features/diff/Review";
import type { ReviewBatch } from "../features/diff/reviewComments";
import { FilesPane, type FilesPaneProps } from "../features/files/FilesPane";
import { SidePane, type SidePaneProps } from "../features/side/SidePane";
import type { ShellProjectRow } from "../features/sidebar/index";
import { Sidecar } from "../features/swarm/Sidecar";
import { TerminalPane } from "../features/terminal/TerminalPane";
import { LandingBar } from "../features/worktree/WorktreeBar";
import type { Workbench } from "../features/worktree/model";
import { tr } from "../shared/i18n";
import type { ResolvedRightPaneTabSlot } from "../shared/slotRegistry";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { BrowserSlot } from "./BrowserSlot";
import { keyOf, type Target, type WorkbenchHost } from "./contracts";
import type { RightWorkbenchMode } from "./RightWorkbenchTabBar";

type ReviewProps = Parameters<typeof ReviewPane>[0];
type TerminalProps = Parameters<typeof TerminalPane>[0];
type SwarmProps = Parameters<typeof Sidecar>[0];

export type WorkbenchPanesProps = {
  host: WorkbenchHost;
  focusGuard: TerminalProps["focusGuard"];
  active: () => Target | null;
  inspectorVisible: () => boolean;
  inspectorMode: () => RightWorkbenchMode;
  retainedOwner: () => string;
  workspaceProject: () => ShellProjectRow | undefined;
  openedThreadKey: () => string;
  threadVisible: () => boolean;
  closeWorkbench: () => void;
  closeWorkbenchWithFocusReturn: () => void;
  selectWorkbenchMode: (mode: RightWorkbenchMode) => void;
  files: {
    mountedFiles: () => boolean;
    filesTarget: FilesPaneProps["targetFile"];
    hostMediaLoader?: FilesPaneProps["hostMediaLoader"];
    threadFileOps: (target: Target) => FilesPaneProps["externalFileOps"];
  };
  changes: {
    mountedChanges: () => boolean;
    worktreeModel: () => Workbench | undefined;
    turns: () => ReviewProps["turns"];
    reviewTarget: ReviewProps["targetReview"];
    onWorkspaceSummary: (target: Target, project: ShellProjectRow, stats: ReviewFileStats) => void;
    onSendComments: (target: Target, batch: ReviewBatch) => boolean;
  };
  terminal: {
    terminalMounted: () => boolean;
    terminalFocusRequest: () => number;
    onTerminalState: TerminalProps["onStateChange"];
    terminalChannel: (target: Target) => TerminalProps["connectChannel"];
    terminalPreview: TerminalProps["initialPreview"];
    closeTerminalCompletely: () => void;
  };
  browser: Parameters<typeof BrowserSlot>[0];
  side: {
    hasActiveProject: () => boolean;
    sideMountNonce: () => number;
    mountedSide: () => boolean;
    projects: () => ShellProjectRow[];
    getSideParentOwner: (key: string) => SidePaneProps["owner"];
    sideStore: () => SidePaneProps["store"];
    sideObserver: SidePaneProps["observer"];
    onSideFocus: SidePaneProps["onFocusAreaChange"];
    onSideCloseFocusReturn: SidePaneProps["onCloseFocusReturn"];
  };
  swarm: {
    mountedSwarm: () => boolean;
    swarmAvailable: () => boolean;
    swarm: SwarmProps["swarm"];
    swarmWorktrees: SwarmProps["worktrees"];
  };
  plugins: {
    pluginTabs: readonly ResolvedRightPaneTabSlot[];
    retainedPluginOwner: () => string;
    mountedPluginTabs: () => ReadonlySet<string>;
    canRunPluginSlot: (tab: ResolvedRightPaneTabSlot) => boolean;
    renderPlugin: (tab: ResolvedRightPaneTabSlot, scope: string) => JSX.Element;
  };
};

// Selection controls visibility. Each slot keeps its own mount condition and lifetime.
export function WorkbenchPanes(props: WorkbenchPanesProps) {
  const {
    host, active, inspectorVisible, inspectorMode, retainedOwner, workspaceProject, openedThreadKey,
    threadVisible, closeWorkbench, closeWorkbenchWithFocusReturn, selectWorkbenchMode,
    focusGuard,
  } = props;
  const { mountedFiles, filesTarget, hostMediaLoader, threadFileOps } = props.files;
  const { mountedChanges, worktreeModel, turns, reviewTarget, onWorkspaceSummary, onSendComments } = props.changes;
  const { terminalMounted, terminalFocusRequest, onTerminalState, terminalChannel,
    terminalPreview, closeTerminalCompletely } = props.terminal;
  const { hasActiveProject, sideMountNonce, mountedSide, projects, getSideParentOwner,
    sideStore, sideObserver, onSideFocus, onSideCloseFocusReturn } = props.side;
  const { mountedSwarm, swarmAvailable, swarm, swarmWorktrees } = props.swarm;
  const { pluginTabs, retainedPluginOwner, mountedPluginTabs, canRunPluginSlot, renderPlugin } = props.plugins;
  return (
    <View testID="workbench.body" class="flex-1 min-h-0">
      <View
        testID="workbench.slot.files"
        class="flex-1 min-h-0"
        classList={{ hidden: inspectorMode() !== "files" }}
      >
        {() => {
          const scope = retainedOwner();
          if (!scope || !mountedFiles()) return null;
          const target = untracked(active);
          const project = workspaceProject();
          if (target && openedThreadKey() !== keyOf(target)) return null;
          return target && project ? (
            <FilesPane
              host={host}
              target={target}
              project={project}
              targetFile={filesTarget}
              hostMediaLoader={hostMediaLoader}
              externalFileOps={threadFileOps(target)}
              close={closeWorkbenchWithFocusReturn}
            />
          ) : (
            <SurfaceButton
              label={tr("Close files")}
              onPress={closeWorkbenchWithFocusReturn}
            />
          );
        }}
      </View>
      <View
        testID="workbench.slot.changes"
        class="flex-1 min-h-0"
        classList={{ hidden: inspectorMode() !== "changes" }}
      >
        {() => {
          const model = worktreeModel();
          return model && mountedChanges() && inspectorMode() === "changes" && model.tree()
            ? <LandingBar model={model} /> : null;
        }}
        {() => {
          const scope = retainedOwner();
          if (!scope || !mountedChanges()) return null;
          const target = untracked(active);
          const project = workspaceProject();
          return target && project ? (
            <ReviewPane
              host={host}
              target={target}
              project={project}
              turns={turns()}
              targetReview={reviewTarget}
              threadReady={() => openedThreadKey() === keyOf(target)}
              onWorkspaceSummary={(stats) => onWorkspaceSummary(target, project, stats)}
              close={closeWorkbenchWithFocusReturn}
              onSendComments={(batch) => onSendComments(target, batch)}
            />
          ) : (
            <SurfaceButton
              label={tr("Close changes")}
              onPress={closeWorkbenchWithFocusReturn}
            />
          );
        }}
      </View>
      <View
        testID="workbench.slot.terminal"
        class="flex-1 min-h-0"
        classList={{ hidden: inspectorMode() !== "terminal" }}
      >
        {() => {
          // 终端归属在右侧工作台切换与折叠之外：隐藏仅保活 PTY，关闭最后标签、切线程（隐藏态）或断连时卸载并终止 PTY。
          const target = active();
          const owner = host.authority?.();
          return terminalMounted() && target && owner ? (
            <TerminalPane
              visible={() =>
                inspectorVisible() &&
                inspectorMode() === "terminal" &&
                threadVisible() &&
                active() === target
              }
              focusRequest={terminalFocusRequest}
              focusGuard={focusGuard}
              hostId={owner.hostId}
              principal={owner.principal}
              projectId={target.projectId}
              threadId={target.threadId}
              onStateChange={onTerminalState}
              connectChannel={terminalChannel(target)}
              initialPreview={terminalPreview}
              close={closeTerminalCompletely}
            />
          ) : null;
        }}
      </View>
      <BrowserSlot {...props.browser} />
      <View
        testID="workbench.slot.side"
        class="flex-1 min-h-0"
        classList={{ hidden: inspectorMode() !== "side" }}
      >
        {() => {
          const scope = retainedOwner();
          const hasProject = hasActiveProject();
          sideMountNonce();
          if (!scope || !mountedSide()) return null;
          const target = untracked(active);
          if (!target) {
            return (
              <SurfaceButton
                label={tr("Close Side Chat")}
                onPress={closeWorkbenchWithFocusReturn}
              />
            );
          }
          const project = hasProject
            ? untracked(() => projects().find((p) => p.projectId === target.projectId))
            : undefined;
          const parentKey = keyOf(target);
          const parentOwner = getSideParentOwner(parentKey);
          const targetProjectId = target.projectId;
          return (
            <SidePane
              host={host}
              target={target}
              project={project}
              getServiceGeneration={() =>
                projects().find((p) => p.projectId === targetProjectId)?.serviceGeneration
              }
              store={sideStore()}
              owner={parentOwner}
              observer={sideObserver}
              close={closeWorkbench}
              onFocusAreaChange={onSideFocus}
              onComposingChange={(composing) => focusGuard.setComposing(composing, "side")}
              onCloseFocusReturn={onSideCloseFocusReturn}
            />
          );
        }}
      </View>
      <View
        testID="workbench.slot.swarm"
        class="flex-1 min-h-0"
        classList={{ hidden: inspectorMode() !== "swarm" }}
      >
        {() => {
          const scope = retainedOwner();
          if (!scope || !mountedSwarm() || !swarmAvailable()) return null;
          return (
            <Sidecar
              swarm={swarm}
              worktrees={swarmWorktrees}
              onOpenMemberChanges={() => selectWorkbenchMode("changes")}
              collapse={closeWorkbench}
            />
          );
        }}
      </View>
      {pluginTabs.map((tab) => {
        const tabMountKey = computed(() => {
          const pluginScope = retainedPluginOwner();
          if (!pluginScope || !mountedPluginTabs().has(tab.slotKey)) return "";
          if (!canRunPluginSlot(tab)) return "";
          return pluginScope;
        });
        return (
          <View
            testID={"workbench.slot." + tab.slotKey}
            class="flex-1 min-h-0"
            classList={{ hidden: inspectorMode() !== tab.slotKey }}
          >
            {() => {
              const pluginScope = tabMountKey();
              if (!pluginScope) return null;
              return untracked(() => renderPlugin(tab, pluginScope));
            }}
          </View>
        );
      })}
    </View>
  );
}
