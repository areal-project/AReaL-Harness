import { catalogs } from "../i18n/messages.js";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  clearPluginCenterCache,
  createPluginCenterSnapshot,
  runPluginCatalogRefresh,
  type PluginCenterSnapshotState,
} from "./usePluginCenter.js";
import type { PluginCommand, PluginList } from "./pluginTypes.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleCatalog = (revision: number, name: string): PluginList => ({
  revision,
  data: [
    {
      id: `${name}@official`,
      name,
      displayName: name,
      description: `${name} description`,
      version: "1.0.0",
      source: `/market/${name}`,
      sourceKind: "marketplace",
      sourceDigest: "a".repeat(64),
      installed: false,
      enabled: false,
      revision,
      skills: [],
      components: [],
      diagnostics: [],
    },
  ],
  marketplaces: [
    {
      name: "official",
      root: "/market",
      sourceUrl: "https://github.com/Sailfishc/areal-plugin.git",
    },
  ],
  errors: [],
});

afterEach(() => {
  clearPluginCenterCache();
});

describe("usePluginCenter async coordination and cache isolation", () => {
  it("publishes catalog immediately after pluginStoreSnapshot without waiting for slow MCP/hooks reads", async () => {
    const snapshotGate = deferred<{ list: PluginList; detail: null }>();
    const mcpGate = deferred<{ data: unknown[] }>();
    const api = (async (request: { operation: string }) => {
      if (request.operation === "pluginStoreSnapshot") return snapshotGate.promise;
      if (request.operation === "pluginCapabilities") return { enabled: true };
      if (request.operation === "pluginMcp") return mcpGate.promise;
      if (request.operation === "pluginHooks") return { data: [] };
      throw new Error(`unexpected ${request.operation}`);
    }) as unknown as PluginCommand;

    let state = createPluginCenterSnapshot("proj-a");
    const apply = (patch: Partial<PluginCenterSnapshotState>) => {
      state = { ...state, ...patch };
    };

    const run = runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: true,
      background: false,
      generation: 1,
      isCurrent: () => true,
      getCurrentState: () => state,
      applyState: apply,
    });

    expect(state.loading).toBe(true);
    expect(state.catalog).toBeNull();

    const list = sampleCatalog(1, "alpha");
    snapshotGate.resolve({ list, detail: null });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // MCP 仍在等待时，目录快照必须已立即可见。
    expect(state.catalog).toEqual(list);
    expect(state.loading).toBe(true);

    mcpGate.resolve({ data: [{ pluginId: "alpha@official", servers: [] }] });
    await run;

    expect(state.loading).toBe(false);
    expect(state.supported).toBe(true);
    expect(state.allConnections).toHaveLength(1);
  });

  it("clears loading when a newer background refresh supersedes a foreground manual refresh", async () => {
    const fgSnapshot = deferred<{ list: PluginList; detail: null }>();
    const bgSnapshot = deferred<{ list: PluginList; detail: null }>();
    let snapshotCalls = 0;
    const api = (async (request: { operation: string }) => {
      if (request.operation === "pluginStoreSnapshot") {
        snapshotCalls += 1;
        return snapshotCalls === 1 ? fgSnapshot.promise : bgSnapshot.promise;
      }
      if (request.operation === "pluginCapabilities") return { enabled: true };
      if (request.operation === "pluginMcp") return { data: [] };
      if (request.operation === "pluginHooks") return { data: [] };
      throw new Error(`unexpected ${request.operation}`);
    }) as unknown as PluginCommand;

    let state: PluginCenterSnapshotState = {
      ...createPluginCenterSnapshot("proj-a"),
      catalog: sampleCatalog(1, "cached"),
      supported: true,
    };
    let currentGen = 0;
    const apply = (patch: Partial<PluginCenterSnapshotState>) => {
      state = { ...state, ...patch };
    };

    const fgGen = ++currentGen;
    const fgRun = runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: true,
      background: false,
      generation: fgGen,
      isCurrent: (g) => g === currentGen,
      getCurrentState: () => state,
      applyState: apply,
    });
    expect(state.loading).toBe(true);

    const bgGen = ++currentGen;
    const bgRun = runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: true,
      background: true,
      generation: bgGen,
      isCurrent: (g) => g === currentGen,
      getCurrentState: () => state,
      applyState: apply,
    });

    // 后台刷新接管更高代际后立刻清除旧前台 loading，避免页面永久停在刷新中。
    expect(state.loading).toBe(false);

    fgSnapshot.resolve({ list: sampleCatalog(2, "stale"), detail: null });
    bgSnapshot.resolve({ list: sampleCatalog(3, "fresh"), detail: null });
    await Promise.all([fgRun, bgRun]);

    expect(state.loading).toBe(false);
    expect(state.catalog?.revision).toBe(3);
  });

  it("isolates cache across projects and restores cached catalog without flash on return", async () => {
    const api = (async (request: { operation: string; projectId?: string }) => {
      if (request.operation === "pluginStoreSnapshot") {
        return { list: sampleCatalog(1, request.projectId ?? "global"), detail: null };
      }
      if (request.operation === "pluginCapabilities") return { enabled: true };
      if (request.operation === "pluginMcp") return { data: [] };
      if (request.operation === "pluginHooks") return { data: [] };
      throw new Error(`unexpected ${request.operation}`);
    }) as unknown as PluginCommand;

    let stateA = createPluginCenterSnapshot("proj-a");
    await runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: true,
      background: false,
      generation: 1,
      isCurrent: () => true,
      getCurrentState: () => stateA,
      applyState: (patch) => {
        stateA = { ...stateA, ...patch };
      },
    });
    expect(stateA.catalog?.data[0]?.name).toBe("proj-a");

    // 切到未访问的 proj-b 不得泄漏 proj-a 缓存。
    const stateB = createPluginCenterSnapshot("proj-b");
    expect(stateB.catalog).toBeNull();
    expect(stateB.supported).toBeNull();

    // 切回 proj-a 立即恢复缓存，首帧无空白闪烁。
    const restoredA = createPluginCenterSnapshot("proj-a");
    expect(restoredA.catalog?.data[0]?.name).toBe("proj-a");
    expect(restoredA.supported).toBe(true);
    expect(restoredA.loading).toBe(false);
  });

  it("retains stale catalog on background failure and clears cache on foreground failure", async () => {
    let shouldFail = false;
    const api = (async (request: { operation: string }) => {
      if (request.operation === "pluginStoreSnapshot") {
        if (shouldFail) throw new Error("network down");
        return { list: sampleCatalog(1, "alpha"), detail: null };
      }
      if (request.operation === "pluginCapabilities") return { enabled: true };
      if (request.operation === "pluginMcp") return { data: [] };
      if (request.operation === "pluginHooks") return { data: [] };
      throw new Error(`unexpected ${request.operation}`);
    }) as unknown as PluginCommand;

    let state = createPluginCenterSnapshot("proj-a");
    await runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: true,
      background: false,
      generation: 1,
      isCurrent: () => true,
      getCurrentState: () => state,
      applyState: (patch) => {
        state = { ...state, ...patch };
      },
    });

    shouldFail = true;
    await runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: false,
      background: true,
      generation: 2,
      isCurrent: () => true,
      getCurrentState: () => state,
      applyState: (patch) => {
        state = { ...state, ...patch };
      },
    });
    expect(state.catalog?.data[0]?.name).toBe("alpha");
    expect(state.readError).toBeTruthy();

    await runPluginCatalogRefresh({
      api,
      projectId: "proj-a",
      connected: false,
      background: false,
      generation: 3,
      isCurrent: () => true,
      getCurrentState: () => state,
      applyState: (patch) => {
        state = { ...state, ...patch };
      },
    });
    expect(state.catalog).toBeNull();
    expect(createPluginCenterSnapshot("proj-a").catalog).toBeNull();
  });
});

it("separates installed plugin version from its label in both locales", () => {
  for (const locale of ["zh-CN", "en"] as const)
    expect(catalogs[locale]["settings.pluginCenter.installedVersionNumber"]).toMatch(
      / \{version\}$/,
    );
});
