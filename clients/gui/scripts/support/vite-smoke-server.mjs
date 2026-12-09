import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite-plus";
import { makeTempDir } from "./temp.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// 仅列出明确的浏览器安全 @areal/workbench 子路径，禁止抓取 package.json exports（会混入 JSON 与通配符）。
export const WORKBENCH_BROWSER_OPTIMIZE_DEPS = Object.freeze([
  "@areal/workbench/shell-ipc",
  "@areal/workbench/desktop-contract",
  "@areal/workbench/desktop-contract/transport",
  "@areal/workbench/desktop-contract/plugin-store",
  "@areal/workbench/model-selection",
  "@areal/workbench/history-projection",
  "@areal/workbench/core-model",
  "@areal/workbench/core-panels",
  "@areal/workbench/core-model-contract",
  "@areal/workbench/desktop-contract/shared",
  "@areal/workbench/desktop-contract/conversation-history",
  "@areal/workbench/desktop-contract/conversation",
  "@areal/workbench/desktop-contract/desktop-control",
  "@areal/workbench/desktop-contract/provider",
  "@areal/workbench/desktop-contract/resource",
  "@areal/workbench/desktop-contract/catalog",
  "@areal/workbench/desktop-contract/feedback",
  "@areal/workbench/desktop-contract/bug-report",
  "@areal/workbench/desktop-contract/cloud",
  "@areal/workbench/desktop-contract/trajectory",
  "@areal/workbench/desktop-contract/management-tasks",
  "@areal/workbench/desktop-contract/workspace-worktrees",
  "@areal/workbench/desktop-contract/library-media",
  "@areal/workbench/desktop-contract/management",
  "@areal/workbench/desktop-contract/workspace",
  "@areal/workbench/desktop-contract/desktop-control-resources",
  "@areal/workbench/desktop-contract/management-context",
  "@areal/workbench/desktop-contract/management-mcp",
  "@areal/workbench/desktop-contract/snapshots",
  "@areal/workbench/desktop-contract/shell-capabilities",
]);

function assertBrowserSafeOptimizeDep(specifier) {
  if (typeof specifier !== "string" || !specifier.trim()) {
    throw new Error(`Invalid optimizeDeps.include entry: ${String(specifier)}`);
  }
  if (specifier.includes("*")) {
    throw new Error(`Wildcard optimizeDeps.include entry is not allowed: ${specifier}`);
  }
  if (specifier.endsWith(".json") || specifier === "@areal/workbench/desktop-profile") {
    throw new Error(`JSON optimizeDeps.include entry is not allowed: ${specifier}`);
  }
  if (
    specifier.startsWith("@areal/workbench/node/") ||
    specifier.startsWith("@areal/workbench/builtin-skills/") ||
    specifier.startsWith("@areal/workbench/desktop-contract/generated/")
  ) {
    throw new Error(`Non-browser or wildcard workbench export is not allowed: ${specifier}`);
  }
}

export function resolveWorkbenchOptimizeDeps(
  extraInclude = [],
  { base = WORKBENCH_BROWSER_OPTIMIZE_DEPS } = {},
) {
  const result = [];
  const seen = new Set();
  for (const specifier of [...base, ...extraInclude]) {
    assertBrowserSafeOptimizeDep(specifier);
    if (!seen.has(specifier)) {
      seen.add(specifier);
      result.push(specifier);
    }
  }
  return result;
}

export function isColdSmokeRun(cold) {
  return cold !== undefined ? Boolean(cold) : process.env.AREAL_SMOKE_COLD === "1";
}

export async function createRendererSmokeServer({
  entry,
  entries,
  include,
  extraOptimizeInclude = [],
  noDiscovery = false,
  oxc,
  plugins = [],
  mode = "design-system",
  cold,
  appType,
  resolve: resolveConfig,
  server: serverConfig = {},
  configFile = join(gui, "renderer/vite.config.ts"),
  root = join(gui, "renderer"),
} = {}) {
  const useColdCache = !noDiscovery && isColdSmokeRun(cold);
  const coldCacheDir = useColdCache ? await makeTempDir("areal-vite-smoke-cache-") : null;
  const optimizeEntries =
    entries !== undefined
      ? entries
      : entry !== undefined
        ? Array.isArray(entry)
          ? entry
          : [entry]
        : undefined;
  const optimizeInclude =
    include !== undefined
      ? resolveWorkbenchOptimizeDeps([...include, ...extraOptimizeInclude], { base: [] })
      : noDiscovery
        ? []
        : resolveWorkbenchOptimizeDeps(extraOptimizeInclude);

  const optimizeDeps = {
    ...(optimizeEntries !== undefined ? { entries: optimizeEntries } : {}),
    ...(noDiscovery ? { noDiscovery: true } : {}),
    include: optimizeInclude,
    ...(useColdCache ? { force: true } : {}),
  };

  try {
    const server = await createServer({
      root,
      configFile,
      ...(mode !== undefined ? { mode } : {}),
      ...(appType !== undefined ? { appType } : {}),
      ...(resolveConfig !== undefined ? { resolve: resolveConfig } : {}),
      ...(oxc !== undefined ? { oxc } : {}),
      ...(coldCacheDir ? { cacheDir: coldCacheDir } : {}),
      optimizeDeps,
      server: { host: "127.0.0.1", port: 0, ...serverConfig },
      plugins,
    });
    if (coldCacheDir) {
      const originalClose = server.close.bind(server);
      server.coldCacheDir = coldCacheDir;
      server.close = async () => {
        try {
          return await originalClose();
        } finally {
          await rm(coldCacheDir, { recursive: true, force: true });
        }
      };
    }
    return server;
  } catch (error) {
    if (coldCacheDir) {
      await rm(coldCacheDir, { recursive: true, force: true });
    }
    throw error;
  }
}
