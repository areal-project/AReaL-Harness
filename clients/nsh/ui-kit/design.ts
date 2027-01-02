import { platform } from "os";
import { reduceMotion, type LayoutAnimationAnimation, type ViewRef, type ViewStyle } from "nsh";
import type { TextViewStyles } from "nsh/base";
import { SIDEBAR_BACKDROP, WINDOW_BACKDROP, sidebarSurfaceFill } from "./material";
import { elevationLadder, hairlineTokens, surfacePalette, surfaceShadows, tokens } from "./desktopTokens";

export { SIDEBAR_BACKDROP, WINDOW_BACKDROP };

/** 统一 Settings 3-Container Shell 几何尺寸（pt）：左导航 224pt + Cuvii 舒适阅读栏 640pt。 */
export const SETTINGS_NAV_WIDTH = 224;
export const SETTINGS_CONTENT_MAX_WIDTH = 640;

/** Alma + Cuvii Settings 排版节奏与内嵌分组卡片几何常量（pt）。 */
export const SETTINGS_SECTION_TOP_GAP = 22;
export const SETTINGS_SECTION_TITLE_BOTTOM_GAP = 6;
export const SETTINGS_CARD_RADIUS = 12;
export const SETTINGS_ROW_MIN_HEIGHT = 48;

/** 统一无边框窗口顶栏高度（pt），与 macOS 交通灯 controlsOffset { x: 14, y: 15 } 居中对齐。 */
export const TITLE_BAR_HEIGHT = 46;

/** macOS 隐藏标题栏交通灯安全区（pt），对齐 Electron `--window-inset: 11 × 8 = 88pt`。 */
export const MACOS_TRAFFIC_LIGHT_SAFE_INSET = 88;

/** 计算主工作区标题栏左侧安全内边距：侧栏隐藏且非全屏时完整避让 macOS 交通灯。 */
export function workspaceHeaderPaddingLeft(options: {
  sidebarVisible: boolean;
  currentPlatform?: string;
  windowMode?: string | null;
  titleBarLeftInset?: number;
  /** NSH 0.12 TitleBar 已为与交通灯重叠的区域添加内边距，普通 View 则需自行避让。 */
  nativeTitleBar?: boolean;
}): number {
  if (options.sidebarVisible) return 12;
  if ((options.currentPlatform ?? platform()) !== "macos") return 12;
  if (options.windowMode === "fullScreen") return 12;
  const inset = options.titleBarLeftInset ?? 0;
  return options.nativeTitleBar
    ? Math.max(12, MACOS_TRAFFIC_LIGHT_SAFE_INSET - inset)
    : Math.max(MACOS_TRAFFIC_LIGHT_SAFE_INSET, inset);
}

/** 滚动容器上下边缘的原生渐隐长度（pt），对应 nsh v0.11 Scroll/List `fadingEdgeLength`。 */
export const EDGE_FADE = { start: 18, end: 18 } as const;

/**
 * 80–120ms 轻克制过渡语义类（100ms ease-out），用于侧栏条目、助手页脚浮现与右侧工作台页签/弹层；
 * 严格遵循系统 Reduce Motion（`motion-reduce:transition-none`），零弹性/滞重动效。
 */
export const SUBTLE_TRANSITION_MS = 100 as const;
export const SUBTLE_COLOR_TRANSITION =
  "transition-colors duration-100 ease-out motion-reduce:transition-none";
export const SUBTLE_OPACITY_TRANSITION =
  "transition-opacity duration-100 ease-out motion-reduce:transition-none";
export const SUBTLE_POPOVER_TRANSITION =
  "transition-opacity duration-100 ease-out motion-reduce:transition-none";

/** 侧栏折叠/展开与右侧工作台开合的物理弹簧参数（严格受 `reduceMotion()` 门控）。 */
export const PANEL_LAYOUT_SPRING: LayoutAnimationAnimation = {
  type: "spring",
  stiffness: 360,
  damping: 32,
};

/**
 * 触发容器级局部布局弹簧（仅作用于目标框架及其兄弟节点，不影响滚动消息列表）。
 * 在开启减少动态效果或节点不支持 `animateLayout` 时静默跳过。
 */
export function animatePanelLayout(
  ref: Pick<ViewRef, "animateLayout"> | null | undefined,
  reduced = reduceMotion(),
): boolean {
  if (reduced || !ref || typeof ref.animateLayout !== "function") return false;
  ref.animateLayout(PANEL_LAYOUT_SPRING);
  return true;
}

/** 仅在可见性/展开态实际发生变化时触发一次局部布局弹簧，避免重复或无变化重排。 */
export function setAnimatedToggle(
  current: boolean,
  next: boolean,
  apply: (value: boolean) => void,
  ref: Pick<ViewRef, "animateLayout"> | null | undefined,
  reduced?: boolean,
): boolean {
  const animated = next !== current ? animatePanelLayout(ref, reduced) : false;
  apply(next);
  return animated;
}

/** 响应式窗口断点与阅读区约束（pt）。 */
export const BREAKPOINTS = {
  compactWidth: 840,
  compactHeight: 720,
  wideWidth: 1440,
  wideHeight: 900,
  minMainWidth: 380,
  readingMaxWidth: 768,
  chatTrackWidth: 736,
  turnGutter: 40,
  compactHorizontalPadding: 12,
  wideHorizontalPadding: 20,
  defaultSidebarWidth: 220,
  prodSidebarWidth: 260,
  minSidebarWidth: 180,
  prodMinSidebarWidth: 220,
  maxSidebarWidth: 420,
} as const;

/** 按当前窗口宽度选择阅读区水平内边距（宽窗 20pt，窄窗 12pt）。 */
export function transcriptHorizontalPadding(windowWidth: number): number {
  return windowWidth >= BREAKPOINTS.wideWidth - 160
    ? BREAKPOINTS.wideHorizontalPadding
    : BREAKPOINTS.compactHorizontalPadding;
}

/** 侧栏语义着色：委托 `material.ts`（macOS 激活时 50% `#80` 毛玻璃，失焦回退 L1 实色）。 */
export function sidebarSurfaceTint(
  scheme: "light" | "dark",
  windowActive = true,
): string {
  return sidebarSurfaceFill(scheme, windowActive);
}

/** 侧栏选中项中性底色（完全消费语义 Token，零硬编码色值）。 */
export function navSelectedFill(scheme: "light" | "dark"): string {
  return surfacePalette(scheme).navSelected;
}

/** 底部输入卡片语义表面与描边（完全消费语义 Token）。 */
export function composerSurfaceColors(scheme: "light" | "dark") {
  const palette = surfacePalette(scheme);
  return {
    bg: palette.composerBg,
    border: palette.composerBorder,
    focusBorder: palette.focusBorder,
  };
}

/** 侧栏会话状态圆点色（attention / running / failed，完全消费语义 Token）。 */
export function statusDotColors(scheme: "light" | "dark") {
  const palette = surfacePalette(scheme);
  return {
    attention: palette.statusAttention,
    running: palette.statusRunning,
    failed: palette.statusFailed,
  };
}

/** 由原生主题跟随窗口外观，调用方只需指定图标角色。 */
export function iconClassFor(
  _scheme: "light" | "dark",
  tone: "default" | "muted" | "inverted" = "default",
): string {
  if (tone === "inverted") return "text-primary-foreground";
  return tone === "muted" ? "text-muted-foreground" : "text-foreground";
}

/** 冷静的低干扰错误/警告底色与描边（完全消费语义 Token）。 */
export function calmNoticeColors(scheme: "light" | "dark") {
  const palette = surfacePalette(scheme);
  return {
    bg: palette.noticeBg,
    border: palette.noticeBorder,
    text: palette.warningText,
  };
}

/** L2 卡片语义样式（0.5pt 细线 + 多层环境/主光阴影 + continuous 超椭圆圆角）。 */
export function l2CardStyle(
  scheme: "light" | "dark",
  options: { expanded?: boolean; radius?: number } = {},
): ViewStyle {
  const ladder = elevationLadder(scheme);
  const line = hairlineTokens(scheme);
  return {
    borderRadius: options.radius ?? tokens.radius.md,
    borderCurve: "continuous",
    borderWidth: line.width,
    borderColor: options.expanded ? line.strong : line.resting,
    backgroundColor: ladder.L2,
    boxShadow: [...surfaceShadows(scheme).card],
  };
}

/** 供 `<TextView>` 使用的语义排版、代码卡、GFM 表格与原生查找高亮样式，100% 源自语义 Token 与 0.5pt 细线。 */
export function markdownViewStyles(scheme: "light" | "dark"): TextViewStyles {
  const palette = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  return {
    root: {
      fontSize: tokens.typography.body,
      lineHeight: 23,
      color: palette.text,
    },
    paragraph: {
      fontSize: tokens.typography.body,
      lineHeight: 23,
      color: palette.text,
    },
    heading: {
      color: palette.text,
      fontWeight: "600",
    },
    heading3: {
      fontSize: tokens.typography.subtitle,
      lineHeight: 24,
      color: palette.text,
      fontWeight: "600",
    },
    codeBlock: {
      backgroundColor: palette.codeBlockBg,
      borderColor: line.resting,
      borderWidth: line.width,
      borderRadius: tokens.radius.md,
      padding: tokens.spacing.sm,
    },
    codeBlockCode: {
      fontSize: 12.5,
      lineHeight: 19,
      color: palette.text,
    },
    code: {
      fontSize: 12.5,
      backgroundColor: palette.codeInlineBg,
      color: palette.text,
    },
    rule: {
      borderTopWidth: line.width,
      borderColor: line.resting,
    },
    link: {
      color: palette.accent,
      textDecorationLine: "underline",
    },
    blockquote: {
      borderColor: line.strong,
      color: palette.muted,
    },
    table: {
      width: "100%",
    },
    tableScroll: {
      width: "100%",
      borderWidth: line.width,
      borderColor: line.resting,
      borderRadius: tokens.radius.sm,
      paddingBottom: 2,
    },
    tableGrid: {
      borderTopColor: line.resting,
      borderLeftColor: line.resting,
    },
    tableHead: {
      backgroundColor: elevationLadder(scheme).L2,
    },
    tableCell: {
      color: palette.text,
      borderRightColor: line.resting,
      borderBottomColor: line.resting,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 6,
      paddingBottom: 6,
      fontSize: 13,
      lineHeight: 19,
    },
    tableHeaderCell: {
      color: palette.muted,
      fontWeight: "600",
      borderRightColor: line.resting,
      borderBottomColor: line.resting,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 6,
      paddingBottom: 6,
      fontSize: 12.5,
      lineHeight: 18,
    },
    searchMatch: {
      backgroundColor: palette.searchMatchBg,
      color: palette.text,
    },
    currentSearchMatch: {
      backgroundColor: palette.searchCurrentBg,
      color: palette.searchCurrentText,
    },
  };
}
