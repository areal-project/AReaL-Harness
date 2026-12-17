// 由 @areal/ui-tokens 生成，源 SHA-256 dd3ab49899afd7db02a0293447f153af1e323253bebae2edee00a13a564dd440
export const tokens = {
  "spacing": {
    "xs": 4,
    "sm": 8,
    "md": 12,
    "lg": 16,
    "xl": 24
  },
  "radius": {
    "sm": 10,
    "md": 12,
    "lg": 16
  },
  "typography": {
    "title": 18,
    "subtitle": 16,
    "body": 14,
    "meta": 12,
    "micro": 11
  }
} as const;

export type SurfacePalette = {
  bg: string;
  sidebarBg: string;
  surface: string;
  surfaceElevated: string;
  border: string;
  borderStrong: string;
  text: string;
  muted: string;
  accent: string;
  accentText: string;
  userBubble: string;
  userBorder: string;
  pillBg: string;
  warningBg: string;
  warningText: string;
  successBg: string;
  successText: string;
};

const LIGHT_PALETTE: SurfacePalette = {
  "bg": "#ffffff",
  "sidebarBg": "#ffffff",
  "surface": "#f8f8f8",
  "surfaceElevated": "#f5f5f5",
  "border": "#ededee",
  "borderStrong": "#e4e4e5",
  "text": "#1a1c1f",
  "muted": "#535557",
  "accent": "#1a1c1f",
  "accentText": "#ffffff",
  "userBubble": "#e8f1ff",
  "userBorder": "#f2f3f3",
  "pillBg": "#eeeeee",
  "warningBg": "#f5f5f5",
  "warningText": "#a55f09",
  "successBg": "#f5f5f5",
  "successText": "#1e813c"
};
const DARK_PALETTE: SurfacePalette = {
  "bg": "#181818",
  "sidebarBg": "#282828",
  "surface": "#1f1f1f",
  "surfaceElevated": "#252525",
  "border": "#2b2b2b",
  "borderStrong": "#333333",
  "text": "#ffffff",
  "muted": "#b9b9b9",
  "accent": "#ffffff",
  "accentText": "#2d2d2d",
  "userBubble": "#20447a",
  "userBorder": "#262626",
  "pillBg": "#2d2d2d",
  "warningBg": "#252525",
  "warningText": "#ff8a30",
  "successBg": "#252525",
  "successText": "#46bf72"
};

export function surfacePalette(scheme: "light" | "dark"): SurfacePalette {
  return scheme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}
