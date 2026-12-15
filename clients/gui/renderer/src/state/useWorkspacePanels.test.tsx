import { afterEach, expect, it, vi } from "vite-plus/test";
import type { PlatformServices } from "../services.js";

const hookRuntime = vi.hoisted(() => {
  let cursor = 0;
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let effectCallbacks: Array<{ deps?: readonly unknown[]; fn: () => void | (() => void) }> = [];
  let cleanups: Array<() => void> = [];
  return {
    reset() {
      for (const cleanup of cleanups) cleanup();
      cleanups = [];
      cursor = 0;
      states.length = 0;
      refs.length = 0;
      effectCallbacks = [];
    },
    render<T>(fn: () => T): T {
      cursor = 0;
      const pending: typeof effectCallbacks = [];
      effectCallbacks = pending;
      const result = fn();
      for (const effect of pending) {
        const cleanup = effect.fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
      return result;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T): T {
      const idx = cursor++;
      if (!(idx in refs)) refs[idx] = { current: factory() };
      return refs[idx].current as T;
    },
    useCallback<T>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      effectCallbacks.push({ fn, deps });
    },
  };
});

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: hookRuntime.useState,
    useRef: hookRuntime.useRef,
    useMemo: hookRuntime.useMemo,
    useCallback: hookRuntime.useCallback,
    useEffect: hookRuntime.useEffect,
  };
});

import { useBrowserWorkspace } from "../app-shell/useBrowserWorkspace.js";
import { useWorkspacePanels } from "./useWorkspacePanels.js";

afterEach(() => {
  hookRuntime.reset();
  vi.useRealTimers();
});

it("reconcileBrowser clears stale browser tabs when Main reports an unowned empty state (browser: null)", () => {
  let panels = hookRuntime.render(() => useWorkspacePanels());
  panels.commitOwner("p1:t1", []);
  panels.replaceTabs(["browser:stale-1", "trajectory", "browser:stale-2"], () => true);
  panels.selectPanel("browser:stale-2");
  panels = hookRuntime.render(() => useWorkspacePanels());
  expect(panels.view.panelTabs).toEqual(["browser:stale-1", "trajectory", "browser:stale-2"]);
  expect(panels.view.panel).toBe("browser:stale-2");

  // 未就绪（刚切换线程或 Web 模式）时不应过早清空标签。
  panels.reconcileBrowser("p1:t1", { resolved: false, workspace: undefined, pages: [] });
  panels = hookRuntime.render(() => useWorkspacePanels());
  expect(panels.view.panelTabs).toEqual(["browser:stale-1", "trajectory", "browser:stale-2"]);

  // Main 明确返回无页面（!owns -> browser: null，无 workspace）时，应清理所有失效浏览器标签并保留其他标签。
  panels.reconcileBrowser("p1:t1", { resolved: true, workspace: undefined, pages: [] });
  panels = hookRuntime.render(() => useWorkspacePanels());
  expect(panels.view.panelTabs).toEqual(["trajectory"]);
  expect(panels.view.panel).toBe("launcher");
});

it("reconcileBrowser preserves web preview tab when resolved without native workspace", () => {
  let panels = hookRuntime.render(() => useWorkspacePanels());
  panels.commitOwner("p1:t1", []);
  panels.replaceTabs(["preview", "browser:stale-1"], () => true);
  panels.selectPanel("preview");
  panels = hookRuntime.render(() => useWorkspacePanels());

  panels.reconcileBrowser("p1:t1", { resolved: true, workspace: undefined, pages: [] });
  panels = hookRuntime.render(() => useWorkspacePanels());
  expect(panels.view.panelTabs).toEqual(["preview"]);
  expect(panels.view.panel).toBe("preview");
});

it("useBrowserWorkspace marks resolved on unowned browser:null state and stays unresolved when preview is unavailable", async () => {
  vi.useFakeTimers();
  const services = {
    preview: vi.fn(async () => ({
      url: "",
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: "",
      browser: null,
    })),
  } as unknown as PlatformServices;

  hookRuntime.render(() => useBrowserWorkspace(services, "p1", "t-unowned", "stale-page"));
  await Promise.resolve();
  await Promise.resolve();
  const unowned = hookRuntime.render(() =>
    useBrowserWorkspace(services, "p1", "t-unowned", "stale-page"),
  );
  expect(unowned.resolved).toBe(true);
  expect(unowned.workspace).toBeUndefined();
  expect(unowned.pages).toEqual([]);

  hookRuntime.reset();
  const unavailableServices = {
    preview: vi.fn(async () => {
      throw new Error("unavailable");
    }),
  } as unknown as PlatformServices;
  hookRuntime.render(() => useBrowserWorkspace(unavailableServices, "p1", "t-web", "stale-page"));
  await Promise.resolve();
  await Promise.resolve();
  const web = hookRuntime.render(() =>
    useBrowserWorkspace(unavailableServices, "p1", "t-web", "stale-page"),
  );
  expect(web.resolved).toBe(false);
  expect(web.pages).toEqual([]);
});

it("an early selection event before the createTab receipt cannot strand the panel in the launcher", () => {
  const render = () => hookRuntime.render(() => useWorkspacePanels());
  let panels = render();
  panels.commitOwner("p:t", []);
  const tabs = ["terminal:a", "files", "file:README", "review", "side:a", "browser:old"];
  panels.replaceTabs(tabs, () => true);
  panels.selectPanel("browser:new");
  const workspace = { selectedPageId: "new" };
  const pages = [{ pageId: "old" }];
  panels.reconcileBrowser("p:t", { workspace, pages });
  panels = render();
  panels.reconcileBrowser("p:t", { workspace, pages: [...pages, { pageId: "new" }] });
  panels = render();
  expect(panels.view.panel).toBe("browser:new");
  expect(panels.view.panelTabs).toEqual([...tabs, "browser:new"]);
});
