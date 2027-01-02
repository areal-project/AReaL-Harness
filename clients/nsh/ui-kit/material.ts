import { platform } from "os";
import { signal, type MacOsBackdrop, type ViewStyle } from "nsh";
import {
  MATERIAL_TOKENS,
  hairlineTokens,
  surfacePalette,
  surfaceShadows,
  tokens,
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

/** Shared material finishes for unified floating overlays and popovers. */
export type FloatingMaterial = "popover" | "opaquePopover" | "modal" | "elevated" | "outlined" | "native";

/** NSH 0.12.0 Apple Liquid Glass material & pre-macOS 26 backdrop blur fallback. */
export const FLOATING_GLASS_EFFECT = "regular" as const;
export const FLOATING_BACKDROP_FILTER = "blur(24px)" as const;

export function floatingMaterialStyle(
  scheme: "light" | "dark",
  material: FloatingMaterial = "popover",
): ViewStyle {
  const palette = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  const shadows = surfaceShadows(scheme);
  const glass: ViewStyle = transparentNavigation()
    ? {
        glassEffect: FLOATING_GLASS_EFFECT,
        backdropFilter: FLOATING_BACKDROP_FILTER,
      }
    : {};
  const translucent = (hex: string) =>
    transparentNavigation() ? withHexAlpha(hex, MATERIAL_TOKENS.floatingAlpha) : hex;

  switch (material) {
    case "opaquePopover":
      return {
        backgroundColor: palette.popoverBg,
        borderCurve: tokens.cornerCurve,
        borderWidth: line.width,
        borderColor: line.strong,
        boxShadow: [...shadows.popover],
      };
    case "modal":
      return {
        ...glass,
        backgroundColor: translucent(palette.modalBg),
        borderCurve: tokens.cornerCurve,
        borderWidth: line.width,
        borderColor: line.strong,
        boxShadow: [...shadows.modal],
      };
    case "elevated":
      return {
        ...glass,
        backgroundColor: translucent(palette.surfaceElevated),
        borderCurve: tokens.cornerCurve,
        borderWidth: line.width,
        borderColor: line.strong,
        boxShadow: [...shadows.popover],
      };
    case "outlined":
    case "native":
    case "popover":
      return {
        ...glass,
        backgroundColor: translucent(palette.popoverBg),
        borderCurve: tokens.cornerCurve,
        borderWidth: line.width,
        borderColor: line.strong,
        boxShadow: [...shadows.popover],
      };
  }
}

/** Liquid Glass floating pill surface (continuous squircle capsule) for transcript jump/action pills. */
export function floatingPillStyle(scheme: "light" | "dark"): ViewStyle {
  return {
    ...floatingMaterialStyle(scheme, "elevated"),
    borderRadius: tokens.radius.pill,
    borderCurve: tokens.cornerCurve,
  };
}
