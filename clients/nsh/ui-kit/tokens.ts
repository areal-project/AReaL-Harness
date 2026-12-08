/**
 * 单一设计 Token 源：对齐 `clients/gui/packages/ui/tokens.json` 的语义层级，
 * 禁止 `ui-kit` 反向依赖任何 Feature 或传输实现。
 */
export const tokens = {
  spacing: {
    xs: 4,
    sm: 8,
    md: 12,
    lg: 16,
    xl: 24,
  },
  radius: {
    sm: 6,
    md: 10,
    lg: 14,
  },
  typography: {
    title: 17,
    subtitle: 14,
    body: 14,
    meta: 12,
    micro: 11,
  },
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
  bg: "#ffffff",
  sidebarBg: "#f6f7f9",
  surface: "#f8fafc",
  surfaceElevated: "#ffffff",
  border: "#e2e8f0",
  borderStrong: "#cbd5e1",
  text: "#0f172a",
  muted: "#475569",
  accent: "#2563eb",
  accentText: "#ffffff",
  userBubble: "#eff6ff",
  userBorder: "#bfdbfe",
  pillBg: "#f1f5f9",
  warningBg: "#fef3c7",
  warningText: "#92400e",
  successBg: "#dcfce7",
  successText: "#166534",
};

const DARK_PALETTE: SurfacePalette = {
  bg: "#141416",
  sidebarBg: "#1b1b1f",
  surface: "#1f2024",
  surfaceElevated: "#25262b",
  border: "#2e3038",
  borderStrong: "#3f424d",
  text: "#f4f4f5",
  muted: "#a1a1aa",
  accent: "#3b82f6",
  accentText: "#ffffff",
  userBubble: "#1e293b",
  userBorder: "#334155",
  pillBg: "#27272a",
  warningBg: "#422006",
  warningText: "#fcd34d",
  successBg: "#052e16",
  successText: "#86efac",
};

export function surfacePalette(scheme: "light" | "dark"): SurfacePalette {
  return scheme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}
