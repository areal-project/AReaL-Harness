import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { exportNshTokens } from "@areal/ui-tokens/nsh-export";

const root = new URL("../../nsh/", import.meta.url);
async function sync(file, content) {
  const url = new URL(file, root);
  if (process.argv.includes("--check"))
    assert((await readFile(url)).equals(Buffer.from(content)), "Regenerate " + file);
  else await writeFile(url, content);
}

const manifest = JSON.parse(await readFile(new URL("nsh.json", root), "utf8"));
assert.equal(manifest.theme, "theme.json");
await sync("ui-kit/tokens.ts", exportNshTokens().tokensTs);
// 先更新共享令牌，再加载依赖它的桌面扩展，确保一次生成即可收敛。
const { surfacePalette, tokens } = await import("../../nsh/ui-kit/desktopTokens.ts");
function colors(mode) {
  const p = surfacePalette(mode);
  return {
    background: p.bg,
    foreground: p.text,
    surface: p.surface,
    "surface-elevated": p.surfaceElevated,
    card: p.surfaceElevated,
    "card-foreground": p.text,
    popover: p.popoverBg,
    "popover-foreground": p.text,
    primary: p.accent,
    "primary-foreground": p.accentText,
    secondary: p.surface,
    "secondary-foreground": p.text,
    muted: p.pillBg,
    "muted-foreground": p.muted,
    accent: p.pillBg,
    "accent-foreground": p.text,
    border: p.border,
    input: p.borderStrong,
    ring: p.focusBorder,
    sidebar: p.sidebarBg,
    "sidebar-foreground": p.text,
    "sidebar-border": p.border,
    "nav-selected": p.navSelected,
    "nav-hover": p.navHover,
    "nav-selected-hover": p.navSelectedHover,
    warning: p.warningText,
    destructive: p.dangerText,
    success: p.successText,
  };
}
const { radius } = tokens;
const cssVars = {
  theme: {
    radius: radius.sm + "px",
    "radius-sm": radius.sm + "px",
    "radius-md": radius.md + "px",
    "radius-lg": radius.lg + "px",
    "radius-nav": radius.nav + "px",
    "bot-badge": tokens.botBadge.background,
    "bot-badge-foreground": tokens.botBadge.foreground,
  },
  light: colors("light"),
  dark: colors("dark"),
};
await sync(manifest.theme, JSON.stringify({ cssVars }, null, 2) + "\n");
