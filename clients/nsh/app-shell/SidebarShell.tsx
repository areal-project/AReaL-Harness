import { Text, View, colorScheme, type Signal } from "nsh";
import { Button as BaseButton, ResizablePanel } from "nsh/base";
import { windowState } from "nsh/desktop";
import { Icon } from "nsh-icon";
import { Settings } from "nsh-icon-lucide";
import type { RestartNotice, Sidebar } from "../features/sidebar/Sidebar";
import { tr } from "../shared/i18n";
import { StatusPill, SurfaceButton } from "../ui-kit/SurfacePrimitives";
import {
  BREAKPOINTS, SIDEBAR_BACKDROP, SUBTLE_COLOR_TRANSITION, iconClassFor, sidebarSurfaceTint,
} from "../ui-kit/design";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";
import { RIGHT_WORKBENCH_WIDTHS, type RightWorkbenchMode } from "./RightWorkbenchTabBar";

const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 420;

/** 仅在超窄窗口物理上无法容纳三栏最小宽度时，临时隐藏侧栏而不改写用户折叠开关。 */
export function canFitSidebarWithInspector(options: {
  windowWidth: number;
  sidebarWidth?: number;
  inspectorWidth?: number;
  demo: boolean;
}): boolean {
  if (options.demo) return options.windowWidth >= BREAKPOINTS.compactWidth;
  const minSidebar = BREAKPOINTS.prodMinSidebarWidth;
  const minInspector = Math.min(
    options.inspectorWidth ?? RIGHT_WORKBENCH_WIDTHS.min,
    RIGHT_WORKBENCH_WIDTHS.min,
  );
  return (
    options.windowWidth >=
    minSidebar + minInspector + RIGHT_WORKBENCH_WIDTHS.minChat
  );
}

/** 三栏并排时按可用空间弹性夹紧实际渲染侧栏宽度，保留用户偏好宽度以便收起右侧栏或拉宽窗口后自动恢复。 */
export function computeEffectiveSidebarWidth(options: {
  windowWidth: number;
  preferredWidth: number;
  inspectorOpen: boolean;
  demo: boolean;
}): number {
  const minSidebar = options.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth;
  const preferred = Math.max(minSidebar, clampSidebarWidth(options.preferredWidth));
  if (options.demo || !options.inspectorOpen) return preferred;
  const maxAvailable =
    options.windowWidth - RIGHT_WORKBENCH_WIDTHS.min - RIGHT_WORKBENCH_WIDTHS.minChat;
  return Math.max(minSidebar, Math.min(preferred, Math.floor(maxAvailable)));
}

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

type SidebarShellProps = {
  demo: boolean;
  sidebarVisible: () => boolean;
  renderedSidebarWidth: () => number;
  sidebarWidth: Signal<number>;
  inspectorVisible: () => boolean;
  inspectorOpen: Signal<boolean>;
  inspectorMode: Signal<RightWorkbenchMode>;
  browserOpen: () => boolean;
  sideOpen: () => boolean;
  toggleTheme: () => void;
  fpsOverlay: () => boolean;
  toggleFpsOverlay: () => void;
  settingsSurfaceUnavailable: () => boolean;
  onOpenSettings: () => void;
  list: () => ReturnType<typeof Sidebar> | (() => ReturnType<typeof Sidebar>);
  restartNotice: () => ReturnType<typeof RestartNotice> | null;
};

export function SidebarShell(props: SidebarShellProps) {
  const { sidebarVisible, renderedSidebarWidth, sidebarWidth, inspectorVisible, inspectorOpen,
    inspectorMode, browserOpen, sideOpen, toggleTheme, fpsOverlay, toggleFpsOverlay,
    settingsSurfaceUnavailable } = props;
  const adjustSidebar = (delta: number) => {
    sidebarWidth.set(clampSidebarWidth(sidebarWidth() + delta));
  };

  return (
    <ResizablePanel
      fixed
      testID="sidebar.root"
      role="navigation"
      accessibilityLabel={tr("Conversations")}
      macos={{ backdrop: SIDEBAR_BACKDROP }}
      visible={sidebarVisible()}
      size={renderedSidebarWidth()}
      minSize={props.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth}
      maxSize={Math.max(
        props.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth,
        Math.min(
          MAX_SIDEBAR_WIDTH,
          (windowState()?.contentBounds.size.width ?? 1120) -
            (inspectorVisible() && !props.demo
              ? RIGHT_WORKBENCH_WIDTHS.min + RIGHT_WORKBENCH_WIDTHS.minChat
              : BREAKPOINTS.minMainWidth),
        ),
      )}
      onResize={(event) => {
        const next = clampSidebarWidth(event.size);
        // 仅当不是受三栏弹性上限被动夹紧时更新用户偏好宽度，保留关闭右侧栏或拉宽窗口后的自动恢复。
        if (inspectorVisible() && !props.demo && next === renderedSidebarWidth() && sidebarWidth() > next) {
          return;
        }
        sidebarWidth.set(next);
      }}
      style={
        props.demo
          ? {
              padding: tokens.spacing.md,
              gap: tokens.spacing.sm,
              backgroundColor: sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
            }
          : {
              padding: 0,
              backgroundColor: colorScheme() === "light" ? surfacePalette("light").sidebarPanel : sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
            }
      }
    >
      {props.demo && (
        <Text
          style={{
            fontSize: tokens.typography.title,
            fontWeight: "700",
            color: surfacePalette(colorScheme()).text,
          }}
        >
          AReaL Demo
        </Text>
      )}
      {props.demo && <StatusPill label={tr("Sidebar: {0}px", sidebarWidth())} />}
      {props.list()}
      {props.restartNotice}
      {props.demo ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
          <SurfaceButton
            label={
              inspectorOpen() && !browserOpen() && !sideOpen()
                ? tr("Hide Inspector")
                : tr("Show Inspector")
            }
            active={inspectorOpen() && !browserOpen() && !sideOpen()}
            onPress={() => {
              if (inspectorOpen() && inspectorMode() === "changes") {
                inspectorOpen.set(false);
              } else {
                inspectorMode.set("changes");
                inspectorOpen.set(true);
              }
            }}
          />
          <SurfaceButton
            label={colorScheme() === "dark" ? tr("Light Theme") : tr("Dark Theme")}
            onPress={toggleTheme}
          />
          <SurfaceButton label={tr("Narrow")} onPress={() => adjustSidebar(-24)} />
          <SurfaceButton testID="sidebar.resize" label={tr("Widen")} onPress={() => adjustSidebar(24)} />
          <SurfaceButton
            label={fpsOverlay() ? tr("Hide FPS Pill") : tr("FPS Overlay")}
            onPress={toggleFpsOverlay}
          />
        </View>
      ) : (
        <View
          testID="sidebar.footer"
          class="shrink-0 px-2 pb-2.5"
        >
          <View class="h-px mx-1 mb-2 bg-border" />
          <BaseButton
            testID="surface.settings"
            accessibilityLabel={tr("Settings")}
            onPress={props.onOpenSettings}
            class={`flex-row items-center gap-2 h-8 rounded-(--radius-nav) px-2.5 hover:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
            classList={{ "opacity-65": settingsSurfaceUnavailable() }}
          >
            <Icon icon={Settings} size={15} class={iconClassFor(colorScheme(), "muted")} />
            <Text class="flex-1 text-[13px] text-foreground truncate">
              {tr("Settings")}
            </Text>
          </BaseButton>
        </View>
      )}
    </ResizablePanel>
  );
}
