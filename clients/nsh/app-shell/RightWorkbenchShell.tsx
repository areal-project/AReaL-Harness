import { type JSX, Scroll, Text, View, colorScheme, perfStats, type Signal } from "nsh";
import { ResizablePanel } from "nsh/base";
import { windowState } from "nsh/desktop";
import type { BenchmarkMetrics } from "../features/chat/benchmarkFixtures";
import { tr } from "../shared/i18n";
import { MetricRow, StatusPill, SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";
import {
  RIGHT_WORKBENCH_WIDTHS, RightWorkbenchTabBar, computeRightWorkbenchDefaultWidth,
  computeRightWorkbenchMaxWidth, type RightWorkbenchMode,
} from "./RightWorkbenchTabBar";
import { canFitSidebarWithInspector, computeEffectiveSidebarWidth } from "./SidebarShell";
import { WorkbenchPanes, type WorkbenchPanesProps } from "./WorkbenchPanes";

export function panelLayout(props: {
  demo: boolean;
  inspectorMode: () => RightWorkbenchMode;
  inspectorExpanded: () => boolean;
  inspectorVisible: () => boolean;
  inspectorMeasuredWidth: () => number | undefined;
  inspectorPreferredWidth: () => number | null;
  swarmPatchVisible: () => boolean;
  sidebarWidth: () => number;
  sidebarCollapsed: () => boolean;
}) {
  const { inspectorMode, inspectorExpanded, inspectorVisible, inspectorMeasuredWidth,
    inspectorPreferredWidth, swarmPatchVisible, sidebarWidth, sidebarCollapsed } = props;
  const noticeRightOffset = () => {
    if (!inspectorVisible()) return tokens.spacing.lg;
    const width =
      inspectorMeasuredWidth() ?? Math.min(inspectorDefaultWidth(), inspectorMaxWidth());
    return width + tokens.spacing.lg;
  };
  const inspectorDefaultWidth = () =>
    computeRightWorkbenchDefaultWidth({
      mode: inspectorMode(),
      expanded: inspectorExpanded(),
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      swarmWide: swarmPatchVisible(),
      demo: props.demo,
      preferredWidth: inspectorPreferredWidth(),
    });

  const sidebarFitsWithInspector = () =>
    canFitSidebarWithInspector({
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      sidebarWidth: sidebarWidth(),
      inspectorWidth: inspectorDefaultWidth(),
      demo: props.demo,
    });

  const sidebarVisible = () => {
    if (sidebarCollapsed()) return false;
    if (!inspectorVisible()) return true;
    return sidebarFitsWithInspector();
  };

  const renderedSidebarWidth = () =>
    computeEffectiveSidebarWidth({
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      preferredWidth: sidebarWidth(),
      inspectorOpen: inspectorVisible(),
      demo: props.demo,
    });

  const inspectorMaxWidth = () =>
    !inspectorVisible()
      ? RIGHT_WORKBENCH_WIDTHS.max
      : computeRightWorkbenchMaxWidth({
          windowWidth: windowState()?.contentBounds.size.width ?? 1120,
          sidebarWidth: renderedSidebarWidth(),
          sidebarVisible: sidebarVisible(),
        });

  return { noticeRightOffset, inspectorDefaultWidth, inspectorMaxWidth,
    sidebarFitsWithInspector, sidebarVisible, renderedSidebarWidth };
}

type RightWorkbenchShellProps = {
  demo: boolean;
  customDiff?: () => JSX.Element;
  panes: WorkbenchPanesProps;
  inspectorDefaultWidth: () => number;
  inspectorMaxWidth: () => number;
  inspectorMeasuredWidth: Signal<number | undefined>;
  inspectorPreferredWidth: Signal<number | null>;
  inspectorExpanded: () => boolean;
  rightPanePinned: () => boolean;
  swarmPatchVisible: () => boolean;
  terminalDisabled: () => boolean;
  terminalRunning: () => boolean;
  swarmRunning: () => boolean;
  onTogglePin: () => void;
  onToggleExpand: () => void;
  onCloseDemo: () => void;
  metrics: () => BenchmarkMetrics;
};

export function RightWorkbenchShell(props: RightWorkbenchShellProps) {
  const { inspectorDefaultWidth, inspectorMaxWidth, inspectorMeasuredWidth, inspectorPreferredWidth,
    inspectorExpanded, rightPanePinned, swarmPatchVisible, terminalDisabled, swarmRunning } = props;
  const { inspectorVisible, inspectorMode, active, threadVisible,
    selectWorkbenchMode, closeWorkbenchWithFocusReturn } = props.panes;
  const { swarmAvailable, swarm } = props.panes.swarm;
  const { canRunPluginSlot, pluginTabs } = props.panes.plugins;
  return (
    <ResizablePanel
      fixed
      testID="inspector.root"
      size={
        inspectorVisible()
          ? Math.min(inspectorDefaultWidth(), inspectorMaxWidth())
          : inspectorDefaultWidth()
      }
      minSize={RIGHT_WORKBENCH_WIDTHS.min}
      maxSize={inspectorMaxWidth()}
      visible={inspectorVisible()}
      onResize={(event) => {
        if (!inspectorVisible()) return;
        const next = Math.max(
          RIGHT_WORKBENCH_WIDTHS.min,
          Math.min(RIGHT_WORKBENCH_WIDTHS.max, Math.round(event.size)),
        );
        inspectorMeasuredWidth.set(next);
        if (props.demo || inspectorExpanded() || swarmPatchVisible()) return;
        const currentTarget = Math.min(inspectorDefaultWidth(), inspectorMaxWidth());
        const currentPreferred = inspectorPreferredWidth();
        // 仅当不是受窄窗上限被动夹紧时记录用户拖拽宽度，切页签与放宽窗口时无缝保留。
        if (next === currentTarget && currentPreferred !== null && currentPreferred > next) {
          return;
        }
        if (next !== currentTarget || currentPreferred !== null) {
          inspectorPreferredWidth.set(next);
        }
      }}
      style={
        props.demo
          ? {
              padding: tokens.spacing.md,
              gap: tokens.spacing.sm,
              backgroundColor: surfacePalette(colorScheme()).sidebarBg,
            }
          : {
              padding: 0,
              backgroundColor: surfacePalette(colorScheme()).bg,
            }
      }
    >
      {() => {
        if (props.demo) return null;
        if (props.customDiff) return props.customDiff();
        return (
          <View testID="workbench.container" class="flex-1 min-h-0">
            <RightWorkbenchTabBar
              activeMode={inspectorMode}
              threadVisible={threadVisible}
              hasActiveThread={() => Boolean(active())}
              terminalDisabled={terminalDisabled}
              terminalRunning={props.terminalRunning}
              browserDisabled={() => !active()?.projectId}
              swarmAvailable={swarmAvailable}
              swarmOpenAskCount={() => swarm.current()?.openAsks.length ?? 0}
              swarmRunning={swarmRunning}
              pinned={rightPanePinned}
              expanded={inspectorExpanded}
              swarmPatchVisible={swarmPatchVisible}
              panelWidth={() =>
                inspectorMeasuredWidth() ?? Math.min(inspectorDefaultWidth(), inspectorMaxWidth())
              }
              pluginTabs={pluginTabs.map((tab) => ({
                slotKey: tab.slotKey,
                iconName: tab.iconName,
                label: tab.label,
                disabled: () => !canRunPluginSlot(tab),
              }))}
              onSelectMode={selectWorkbenchMode}
              onTogglePin={props.onTogglePin}
              onToggleExpand={props.onToggleExpand}
              onClose={closeWorkbenchWithFocusReturn}
            />
            <WorkbenchPanes {...props.panes} />
          </View>
        );
      }}
      {props.demo && <SurfaceButton label={tr("Close")} onPress={props.onCloseDemo} />}
      {props.demo && <DemoInspector metrics={props.metrics} demo={props.demo} />}
    </ResizablePanel>
  );
}

function formatMemoryMiB(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "measuring…";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function DemoInspector(props: { metrics: () => BenchmarkMetrics; demo: boolean }) {
  const { metrics } = props;
  return (
    <Scroll style={{ flex: 1 }}>
      <View style={{ gap: tokens.spacing.sm }}>
        <Text
          style={{
            fontSize: tokens.typography.title,
            color: surfacePalette(colorScheme()).text,
          }}
        >
          {tr("Inspector")}</Text>
        <StatusPill label={props.demo ? tr("Mode: offline demo") : tr("Mode: ordinary-host-ws")} />
        <Text
          style={{
            fontSize: tokens.typography.micro,
            color: surfacePalette(colorScheme()).muted,
          }}
        >
          {tr("LIVE TELEMETRY")}</Text>
        {() => {
          const stats = perfStats();
          const bench = metrics();
          const fpsLabel = stats
            ? tr("{0} fps{1}", Math.round(stats.fps), stats.refreshRate ? ` / ${Math.round(stats.refreshRate)} Hz` : "")
            : tr("waiting for frames…");
          const dropLabel = stats ? `${(stats.dropped * 100).toFixed(1)}%` : "—";
          return (
            <View style={{ gap: tokens.spacing.xs }}>
              <MetricRow
                label={tr("Frame Rate")}
                value={fpsLabel}
                hint={tr("Dropped frames: {0}", dropLabel)}
              />
              <MetricRow
                label={tr("App Physical Memory")}
                value={formatMemoryMiB(stats?.memory)}
                hint={tr("Electron renderer working set: 401–508 MiB")}
              />
              <MetricRow
                label={tr("Loaded Turns (Native List)")}
                value={`${bench.turnCount} turns`}
                hint={
                  bench.installMs !== undefined
                    ? tr("Last install: {0} ms (Electron P50: 67.3 ms)", bench.installMs)
                    : tr("Click Load 1,500 Turns to measure")
                }
              />
              <MetricRow
                label={tr("64 KiB textAppend Stream")}
                value={
                  bench.streamSteps !== undefined
                    ? `${bench.streamSteps}/${bench.streamTotalSteps ?? 200} · ${((bench.streamWireBytes ?? 0) / 1024).toFixed(1)} KB`
                    : tr("Idle")
                }
                hint={
                  bench.streamMs !== undefined
                    ? tr("Elapsed: {0} ms (Electron WS: 214.7 KB)", bench.streamMs)
                    : tr("Click Stream 64 KiB (Live) to watch Markdown stream")
                }
              />
            </View>
          );
        }}
        <Text
          style={{
            fontSize: tokens.typography.micro,
            color: surfacePalette(colorScheme()).muted,
            marginTop: tokens.spacing.xs,
          }}
        >
          {tr("WHAT TO CHECK VS ELECTRON")}</Text>
        <MetricRow
          label={tr("1. 1,500-Turn Markdown Scroll")}
          value="Load 1,500 Turns → scroll fast"
          hint={tr("Watch FPS & dropped % in this panel.")}
        />
        <MetricRow
          label={tr("2. Concurrent 64 KiB Stream + IME")}
          value="Stream 64 KiB → type Chinese"
          hint={tr("Verify Enter during Pinyin composition never sends early.")}
        />
        <MetricRow
          label={tr("3. Split Pane Resize")}
          value="Drag divider between panes"
          hint={tr("Compare native AppKit frame pacing against Electron.")}
        />
      </View>
    </Scroll>
  );
}
