import { expect, test } from "nsh/test";
import { userBubbleStyle } from "../features/chat/UserBubble";
import { sidebarSurfaceTint } from "../ui-kit/design";
import {
  MATERIAL_TOKENS,
  contrastRatio,
  hairlineTokens,
  surfacePalette,
  tokens,
} from "../ui-kit/desktopTokens";
import {
  FLOATING_BACKDROP_FILTER,
  FLOATING_GLASS_EFFECT,
  floatingMaterialStyle,
  materialPalette,
  setTransparentNavigation,
  sidebarSurfaceFill,
  transparentNavigation,
} from "../ui-kit/material";

test("sidebarSurfaceTint enables 50% vibrancy in both Light and Dark with unfocused opaque fallback and AA contrast", () => {
  const prev = transparentNavigation();
  try {
    setTransparentNavigation(true);
    for (const scheme of ["light", "dark"] as const) {
      const palette = surfacePalette(scheme);
      const focused = sidebarSurfaceTint(scheme, true);
      expect(focused).toBe(palette.sidebarTintVibrant);
      expect(focused).toBe(sidebarSurfaceFill(scheme, true));
      expect(focused.endsWith(MATERIAL_TOKENS.sidebarAlpha)).toBe(true);
      if (scheme === "light") {
        expect(focused).not.toBe(palette.sidebarPanel);
      }
      expect(sidebarSurfaceTint(scheme, false)).toBe(palette.sidebarTintOpaque);

      const vibrant = materialPalette(scheme, true);
      expect(vibrant.muted).toBe(palette.mutedInk);
      expect(vibrant.faint).toBe(palette.mutedInk);
      expect(contrastRatio(vibrant.faint, palette.sidebarTintOpaque)).toBeGreaterThanOrEqual(4.5);

      const unfocused = materialPalette(scheme, false);
      expect(unfocused.faint).toBe(palette.faint);
    }
  } finally {
    setTransparentNavigation(prev);
  }
});

test("floatingMaterialStyle enables Liquid Glass, blur fallback, continuous corners, and keeps opaquePopover solid", () => {
  const prev = transparentNavigation();
  try {
    for (const scheme of ["light", "dark"] as const) {
      const palette = surfacePalette(scheme);
      const line = hairlineTokens(scheme);

      setTransparentNavigation(true);
      for (const material of ["popover", "modal", "elevated", "outlined", "native"] as const) {
        const style = floatingMaterialStyle(scheme, material);
        expect(style.glassEffect).toBe(FLOATING_GLASS_EFFECT);
        expect(style.backdropFilter).toBe(FLOATING_BACKDROP_FILTER);
        expect(style.borderCurve).toBe("continuous");
        expect(style.borderWidth).toBe(line.width);
        expect(style.borderColor).toBe(line.strong);
        expect(typeof style.backgroundColor).toBe("string");
        expect(String(style.backgroundColor).endsWith(MATERIAL_TOKENS.floatingAlpha)).toBe(true);
        expect(Array.isArray(style.boxShadow) && style.boxShadow.length >= 2).toBe(true);
        const baseHex = String(style.backgroundColor).slice(0, 7);
        expect(contrastRatio(palette.text, baseHex)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.muted, baseHex)).toBeGreaterThanOrEqual(4.5);
      }

      const opaque = floatingMaterialStyle(scheme, "opaquePopover");
      expect(opaque.glassEffect).toBe(undefined);
      expect(opaque.backdropFilter).toBe(undefined);
      expect(opaque.backgroundColor).toBe(palette.popoverBg);
      expect(opaque.borderCurve).toBe("continuous");
      expect(opaque.borderWidth).toBe(line.width);

      setTransparentNavigation(false);
      for (const material of ["popover", "modal", "elevated", "outlined", "native"] as const) {
        const fallback = floatingMaterialStyle(scheme, material);
        expect(fallback.glassEffect).toBe(undefined);
        expect(fallback.backdropFilter).toBe(undefined);
        expect(fallback.borderCurve).toBe("continuous");
        expect(fallback.borderWidth).toBe(line.width);
        expect(String(fallback.backgroundColor).length).toBe(7);
      }
    }
  } finally {
    setTransparentNavigation(prev);
  }
});

test("userBubbleStyle uses calm neutral stationery in Light and charcoal hairline in Dark", () => {
  const light = surfacePalette("light");
  const dark = surfacePalette("dark");
  const lightBubble = userBubbleStyle("light");
  const darkBubble = userBubbleStyle("dark");

  expect(lightBubble.backgroundColor).toBe(light.surfaceElevated);
  expect(lightBubble.backgroundColor).not.toBe(light.userBubble);
  expect(lightBubble.borderWidth).toBe(tokens.border.hairline);
  expect(lightBubble.borderColor).toBe(hairlineTokens("light").resting);
  expect(lightBubble.borderCurve).toBe("continuous");
  expect(contrastRatio(light.text, light.surfaceElevated)).toBeGreaterThanOrEqual(4.5);

  expect(darkBubble.borderWidth).toBe(tokens.border.hairline);
  expect(darkBubble.borderColor).toBe(dark.userBorder);
  expect(darkBubble.borderCurve).toBe("continuous");
});
