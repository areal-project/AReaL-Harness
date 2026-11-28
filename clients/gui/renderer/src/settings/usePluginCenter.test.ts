import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearPluginCenterCache, usePluginCenter } from "./usePluginCenter.js";
import type { PluginCommand, PluginList } from "./pluginTypes.js";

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

describe("usePluginCenter cache and project isolation", () => {
  it("starts clean per project and never leaks catalog across projects", () => {
    const snapshots: Array<{ projectId?: string; catalog: PluginList | null; loading: boolean }> =
      [];
    const api: PluginCommand = vi.fn(async () => ({
      list: sampleCatalog(1, "alpha"),
      detail: null,
    })) as unknown as PluginCommand;

    function Probe({ projectId, active }: { projectId?: string; active: boolean }) {
      const state = usePluginCenter({
        api,
        projectId,
        connected: true,
        active,
        selected: null,
      });
      snapshots.push({ projectId, catalog: state.catalog, loading: state.loading });
      return null;
    }

    renderToStaticMarkup(createElement(Probe, { projectId: "proj-a", active: false }));
    renderToStaticMarkup(createElement(Probe, { projectId: "proj-b", active: true }));

    expect(snapshots[0]).toEqual({ projectId: "proj-a", catalog: null, loading: false });
    expect(snapshots[1]).toEqual({ projectId: "proj-b", catalog: null, loading: false });
  });
});
