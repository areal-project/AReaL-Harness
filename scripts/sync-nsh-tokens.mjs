import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = new URL("../", import.meta.url);

const UI_TOKENS_SOURCE_FILES = [
  "tokens.json",
  "src/theme.ts",
  "src/generated/theme-defaults.ts",
  "src/generated/palette.ts",
];

export function resolveTokenPaths(repoRoot = DEFAULT_REPO_ROOT) {
  const rootUrl = repoRoot instanceof URL ? repoRoot : new URL(repoRoot);
  return {
    repoRoot: rootUrl,
    nshRoot: new URL("clients/nsh/", rootUrl),
    uiTokensRoot: new URL("packages/ui-tokens/", rootUrl),
    uiTokensExport: new URL("packages/ui-tokens/dist/nsh-export.js", rootUrl),
    uiTokensExportScript: new URL("packages/ui-tokens/scripts/nsh-export.mts", rootUrl),
    desktopTokens: new URL("clients/nsh/ui-kit/desktopTokens.ts", rootUrl),
  };
}

function buildCssVars(surfacePalette, tokens) {
  function colors(mode) {
    const p = surfacePalette(mode);
    return {
      background: p.bg,
      dialog: mode === "dark" ? p.surfaceElevated : p.bg,
      "dialog-overlay": mode === "dark" ? "#00000080" : "#00000066",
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
  return {
    theme: {
      "dialog-animate": "0",
      "shimmer-duration": "1600",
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
}

export async function syncNshTokens({
  check = false,
  repoRoot = DEFAULT_REPO_ROOT,
  exportNshTokens: providedExportNshTokens,
} = {}) {
  const paths = resolveTokenPaths(repoRoot);
  let exportNshTokens = providedExportNshTokens;
  if (!exportNshTokens) {
    const hasLiveSource =
      existsSync(paths.uiTokensExportScript) &&
      UI_TOKENS_SOURCE_FILES.every((rel) => existsSync(new URL(rel, paths.uiTokensRoot)));
    if (hasLiveSource) {
      const { computeNshTokens } = await import(paths.uiTokensExportScript.href);
      const computed = await computeNshTokens(fileURLToPath(paths.uiTokensRoot));
      exportNshTokens = () => computed;
    } else if (existsSync(paths.uiTokensExport)) {
      ({ exportNshTokens } = await import(paths.uiTokensExport.href));
    } else {
      throw new Error(
        `Missing ${fileURLToPath(paths.uiTokensExport)}; run "npm --prefix packages/ui-tokens run build" first`,
      );
    }
  }

  async function sync(file, content) {
    const url = new URL(file, paths.nshRoot);
    if (check) assert((await readFile(url)).equals(Buffer.from(content)), "Regenerate " + file);
    else await writeFile(url, content);
  }

  const manifest = JSON.parse(await readFile(new URL("nsh.json", paths.nshRoot), "utf8"));
  assert.equal(manifest.theme, "theme.json");
  await sync("ui-kit/tokens.ts", exportNshTokens().tokensTs);
  // 先更新共享令牌，再加载依赖它的桌面扩展，确保一次生成即可收敛。
  const { surfacePalette, tokens } = await import(paths.desktopTokens.href);
  const cssVars = buildCssVars(surfacePalette, tokens);
  await sync(manifest.theme, JSON.stringify({ cssVars }, null, 2) + "\n");
}

if (import.meta.main) {
  await syncNshTokens({ check: process.argv.includes("--check") });
}
