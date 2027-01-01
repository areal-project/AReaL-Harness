// 共享令牌的原生扩展，生成文件与 GUI 导出保持一致。
import {
  tokens as shared,
  surfacePalette as palette,
  type SurfacePalette as SharedPalette,
} from "./tokens.ts";
export const tokens = {
  ...shared,
  radius: { ...shared.radius, nav: 8, pill: 999 },
  botBadge: { background: "#10b981", foreground: "#ffffff" },
  cornerCurve: "continuous",
  border: { hairline: 0.5, standard: 1, thick: 2 },
} as const;
export type ShadowLayer = {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly color: string;
};

export type ElevationLadder = {
  readonly L0: string;
  readonly L1: string;
  readonly L2: string;
  readonly L3: string;
  readonly L4: string;
};

export type SurfaceShadows = {
  readonly button: readonly ShadowLayer[];
  readonly card: readonly ShadowLayer[];
  readonly composer: readonly ShadowLayer[];
  readonly popover: readonly ShadowLayer[];
  readonly modal: readonly ShadowLayer[];
};

export type HairlineTokens = {
  readonly width: number;
  readonly resting: string;
  readonly strong: string;
  readonly focus: string;
};

export type SurfacePalette = SharedPalette & {
  faint: string;
  mutedInk: string;
  dangerText: string;
  sidebarTintOpaque: string;
  sidebarTintVibrant: string;
  navSelected: string;
  navHover: string;
  navSelectedHover: string;
  tabSelected: string;
  sidebarPanel: string;
  composerBg: string;
  composerBorder: string;
  focusBorder: string;
  statusAttention: string;
  statusRunning: string;
  statusFailed: string;
  noticeBg: string;
  noticeBorder: string;
  codeBlockBg: string;
  codeInlineBg: string;
  searchMatchBg: string;
  searchCurrentBg: string;
  searchCurrentText: string;
  popoverBg: string;
  modalBg: string;
};

const LIGHT_ELEVATION: ElevationLadder = {
  L0: "#ffffff",
  L1: "#f5f5f7",
  L2: "#f8f8fa",
  L3: "#ffffff",
  L4: "#ffffff",
};
const DARK_ELEVATION: ElevationLadder = {
  L0: "#141416",
  L1: "#1c1c1f",
  L2: "#242428",
  L3: "#2c2c31",
  L4: "#34343a",
};

const LIGHT_SHADOWS: SurfaceShadows = {
  button: [
    {
      x: 0,
      y: 1,
      blur: 2,
      spread: 0,
      color: "#1111110f",
    },
  ],
  card: [
    {
      x: 0,
      y: 1,
      blur: 2,
      spread: 0,
      color: "#1111110d",
    },
    {
      x: 0,
      y: 3,
      blur: 10,
      spread: -2,
      color: "#11111110",
    },
  ],
  composer: [
    {
      x: 0,
      y: 2,
      blur: 6,
      spread: 0,
      color: "#11111110",
    },
    {
      x: 0,
      y: 8,
      blur: 20,
      spread: -6,
      color: "#11111114",
    },
  ],
  popover: [
    {
      x: 0,
      y: 4,
      blur: 10,
      spread: -2,
      color: "#11111114",
    },
    {
      x: 0,
      y: 16,
      blur: 36,
      spread: -8,
      color: "#11111124",
    },
  ],
  modal: [
    {
      x: 0,
      y: 8,
      blur: 18,
      spread: -4,
      color: "#1111111a",
    },
    {
      x: 0,
      y: 24,
      blur: 56,
      spread: -10,
      color: "#1111112e",
    },
  ],
};
const DARK_SHADOWS: SurfaceShadows = {
  button: [
    {
      x: 0,
      y: 1,
      blur: 2,
      spread: 0,
      color: "#0000005c",
    },
  ],
  card: [
    {
      x: 0,
      y: 1,
      blur: 2,
      spread: 0,
      color: "#0000006b",
    },
    {
      x: 0,
      y: 4,
      blur: 12,
      spread: -2,
      color: "#00000057",
    },
  ],
  composer: [
    {
      x: 0,
      y: 2,
      blur: 6,
      spread: 0,
      color: "#00000070",
    },
    {
      x: 0,
      y: 10,
      blur: 24,
      spread: -6,
      color: "#0000007a",
    },
  ],
  popover: [
    {
      x: 0,
      y: 4,
      blur: 12,
      spread: -2,
      color: "#00000085",
    },
    {
      x: 0,
      y: 18,
      blur: 40,
      spread: -8,
      color: "#000000b8",
    },
  ],
  modal: [
    {
      x: 0,
      y: 8,
      blur: 20,
      spread: -4,
      color: "#0000009e",
    },
    {
      x: 0,
      y: 28,
      blur: 64,
      spread: -12,
      color: "#000000d1",
    },
  ],
};

const LIGHT_HAIRLINE: HairlineTokens = {
  width: 0.5,
  resting: "#1a1c1f14",
  strong: "#1a1c1f24",
  focus: "#3a83f7",
};
const DARK_HAIRLINE: HairlineTokens = {
  width: 0.5,
  resting: "#ffffff17",
  strong: "#ffffff29",
  focus: "#3a83f7",
};

const LIGHT_PALETTE: SurfacePalette = {
  ...palette("light"),
  sidebarBg: "#f5f5f7",
  surfaceElevated: "#f8f8fa",
  faint: "#66686e",
  mutedInk: "#3a3c40",
  userBorder: "#d6e4fa",
  warningText: "#b45309",
  dangerText: "#d92d20",
  sidebarTintOpaque: "#f5f5f7",
  sidebarTintVibrant: "#f5f5f780",
  navSelected: "#1a1c1f0e",
  navHover: "#0000000d",
  navSelectedHover: "#1a1c1f1a",
  tabSelected: palette("light").bg,
  sidebarPanel: "#f9f9fa",
  composerBg: "#ffffff",
  composerBorder: "#1a1c1f14",
  focusBorder: "#3a83f7",
  statusAttention: "#e07b00",
  statusRunning: "#3a83f7",
  statusFailed: "#d92d20",
  noticeBg: "#faf6f0",
  noticeBorder: "#eadcc9",
  codeBlockBg: "#f5f6f8",
  codeInlineBg: "#eef0f3",
  searchMatchBg: "#f59e0b42",
  searchCurrentBg: "#f59e0b94",
  searchCurrentText: "#1a1c1f",
  popoverBg: "#ffffff",
  modalBg: "#ffffff",
};
const DARK_PALETTE: SurfacePalette = {
  ...palette("dark"),
  bg: "#141416",
  sidebarBg: "#1c1c1f",
  surface: "#1f1f23",
  surfaceElevated: "#242428",
  border: "#2b2b30",
  borderStrong: "#38383f",
  text: "#f5f5f7",
  muted: "#b9b9c0",
  faint: "#8e8e96",
  mutedInk: "#d4d4da",
  accentText: "#141416",
  userBubble: "#26262b",
  userBorder: "#34343b",
  pillBg: "#2c2c31",
  warningBg: "#252528",
  successBg: "#252528",
  dangerText: "#f97066",
  sidebarTintOpaque: "#1c1c1f",
  sidebarTintVibrant: "#1c1c1f80",
  navSelected: "#ffffff14",
  navHover: "#ffffff1a",
  navSelectedHover: "#ffffff26",
  tabSelected: "#333336",
  sidebarPanel: "#1c1c1f",
  composerBg: "#2c2c31",
  composerBorder: "#ffffff1c",
  focusBorder: "#3a83f7",
  statusAttention: "#ff8a30",
  statusRunning: "#3a83f7",
  statusFailed: "#f97066",
  noticeBg: "#26211c",
  noticeBorder: "#3f3326",
  codeBlockBg: "#242428",
  codeInlineBg: "#2a2a2e",
  searchMatchBg: "#fbbf2447",
  searchCurrentBg: "#fbbf249e",
  searchCurrentText: "#141416",
  popoverBg: "#2c2c31",
  modalBg: "#34343a",
};

export const MATERIAL_TOKENS = {
  sidebarAlpha: "80",
  floatingAlpha: "f2",
  minVibrantContrast: 4.5,
} as const;

export function elevationLadder(scheme: "light" | "dark"): ElevationLadder {
  return scheme === "dark" ? DARK_ELEVATION : LIGHT_ELEVATION;
}

export function surfaceShadows(scheme: "light" | "dark"): SurfaceShadows {
  return scheme === "dark" ? DARK_SHADOWS : LIGHT_SHADOWS;
}

export function hairlineTokens(scheme: "light" | "dark"): HairlineTokens {
  return scheme === "dark" ? DARK_HAIRLINE : LIGHT_HAIRLINE;
}

export function surfacePalette(scheme: "light" | "dark"): SurfacePalette {
  return scheme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}

function parseHex6(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").slice(0, 6);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/** 计算两种 hex 色值之间的 WCAG 2.1 对比度比值（1..21）。 */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(parseHex6(fgHex)) + 0.05;
  const l2 = relativeLuminance(parseHex6(bgHex)) + 0.05;
  return Math.max(l1 / l2, l2 / l1);
}
