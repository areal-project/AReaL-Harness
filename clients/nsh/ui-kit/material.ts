import { platform } from "os";
import { signal, type MacOsBackdrop, type ViewStyle } from "nsh";
import {
  MATERIAL_TOKENS,
  hairlineTokens,
  surfacePalette,
  surfaceShadows,
  type SurfacePalette,
} from "./desktopTokens";

/** 窗口级 macOS 原生侧栏毛玻璃材质。 */
export const WINDOW_BACKDROP = "sidebar" as const;

/** 侧栏视图级 NSVisualEffectView 材质配置，失焦自动跟随窗口激活状态回退。 */
export const SIDEBAR_BACKDROP: MacOsBackdrop = {
  material: "sidebar",
  blending: "behindWindow",
  state: "followsWindowActiveState",
};

/** 窗口材质透明开关：macOS 桌面默认开启 50% 毛玻璃，可在失焦或降级场景平滑切回实色。 */
export const transparentNavigation = signal(platform() === "macos");

export function setTransparentNavigation(enabled: boolean): void {
  transparentNavigation.set(enabled);
}

/** 为 6 位 hex 色彩追加透明度通道（无硬编码色值）。 */
export function withHexAlpha(color: string, alphaHex: string): string {
  return /^#[\da-f]{6}$/i.test(color) ? `${color}${alphaHex}` : color;
}

/**
 * 侧栏背景色：macOS 开启毛玻璃且窗口处于激活态时返回 50%（`#80`）语义着色；
 * 窗口失焦或关闭透明时自动回退 L1 不透明实色（blur-opaque fallback）。
 */
export function sidebarSurfaceFill(
  scheme: "light" | "dark",
  windowActive = true,
): string {
  const palette = surfacePalette(scheme);
  return transparentNavigation() && windowActive
    ? palette.sidebarTintVibrant
    : palette.sidebarTintOpaque;
}

/**
 * 毛玻璃表面语义色板：开启 50% 侧栏透底时自动将弱文本 `faint` 抬升至 `mutedInk`，
 * 并将 `muted` 同步抬升至 `mutedInk`，确保任意背板下满足 WCAG AA >= 4.5:1。
 */
export function materialPalette(
  scheme: "light" | "dark",
  windowActive = true,
): SurfacePalette {
  const base = surfacePalette(scheme);
  if (!transparentNavigation() || !windowActive) {
    return base;
  }
  return {
    ...base,
    muted: base.mutedInk,
    faint: base.mutedInk,
  };
}

/** 浮层卡片（Popover / Menu / Toast）材质：更致密的 `#f2` 叠加 0.5pt 细线与 L3 阴影。 */
export function floatingMaterialStyle(scheme: "light" | "dark"): ViewStyle {
  const palette = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  const shadows = surfaceShadows(scheme);
  return {
    backgroundColor: transparentNavigation()
      ? withHexAlpha(palette.popoverBg, MATERIAL_TOKENS.floatingAlpha)
      : palette.popoverBg,
    borderWidth: line.width,
    borderColor: line.strong,
    boxShadow: [...shadows.popover],
  };
}
