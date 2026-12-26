import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { hostDesktopCommand } from "./host-workbench.js";
import { configureHostReadCache, disposeHostReadCache } from "./host-read-cache.js";
import type { Action, Data } from "./services.js";

const hooks = vi.hoisted(() => ({
  states: new Map<number, unknown>(),
  refs: new Map<number, { current: unknown }>(),
  memos: new Map<number, { value: unknown; deps?: readonly unknown[] }>(),
  effects: [] as Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>,
  stateIdx: 0,
  refIdx: 0,
  memoIdx: 0,
  effectIdx: 0,
  mounted: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.states.clear();
    this.refs.clear();
    this.memos.clear();
    this.effects = [];
    this.stateIdx = 0;
    this.refIdx = 0;
    this.memoIdx = 0;
    this.effectIdx = 0;
    this.mounted = false;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      if (!hooks.mounted) return react.useState(initial);
      const index = hooks.stateIdx++;
      if (!hooks.states.has(index)) {
        hooks.states.set(
          index,
          typeof initial === "function" ? (initial as () => unknown)() : initial,
        );
      }
      const setState = (next: unknown) => {
        const current = hooks.states.get(index);
        hooks.states.set(
          index,
          typeof next === "function" ? (next as (value: unknown) => unknown)(current) : next,
        );
      };
      return [hooks.states.get(index), setState];
    },
    useRef: (initial: unknown) => {
      if (!hooks.mounted) return react.useRef(initial);
      const index = hooks.refIdx++;
      if (!hooks.refs.has(index)) hooks.refs.set(index, { current: initial });
      return hooks.refs.get(index);
    },
    useMemo: (factory: () => unknown, deps: readonly unknown[]) => {
      if (!hooks.mounted) return react.useMemo(factory, deps);
      const index = hooks.memoIdx++;
      const prev = hooks.memos.get(index);
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        const value = factory();
        hooks.memos.set(index, { value, deps });
        return value;
      }
      return prev.value;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.mounted) return react.useEffect(fn, deps);
      const index = hooks.effectIdx++;
      const prev = hooks.effects[index];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn() || undefined;
        hooks.effects[index] = { fn, deps, cleanup };
      }
    },
  };
});

import { useWorkspaceChanges, type WorkspaceChanges } from "./useWorkspaceChanges.js";

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
});

function renderHook(project: Data, thread: Data, action: Action): WorkspaceChanges {
  hooks.mounted = true;
  hooks.stateIdx = 0;
  hooks.refIdx = 0;
  hooks.memoIdx = 0;
  hooks.effectIdx = 0;
  let latest!: WorkspaceChanges;
  function Harness() {
    latest = useWorkspaceChanges(project, thread, action);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return latest;
}

describe("useWorkspaceChanges", () => {
  it("invalidates cached workspace reads on tool settlement (200ms) and manual refresh (300ms)", async () => {
    vi.useFakeTimers();
    let stage: "pre-edit" | "post-tool" | "manual-refresh" = "pre-edit";
    const workbench = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      const request = params.request as Record<string, unknown>;
      if (request.operation === "info") {
        return { head: `sha-${stage}`, branch: "main" };
      }
      if (request.operation === "review") {
        if (stage === "pre-edit") return { files: [] };
        if (stage === "post-tool") return { files: [{ path: "a.ts", additions: 3, deletions: 1 }] };
        return { files: [{ path: "a.ts", additions: 5, deletions: 2 }] };
      }
      return {};
    });
    const client = {
      snapshot: () => ({
        connection: "ready",
        identity: {
          hostId: "host-1",
          hostGeneration: "host-gen-1",
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
        },
      }),
      writable: () => true,
      workbench,
    } as unknown as HostClient;
    configureHostReadCache(client, () => "svc-gen-1");
    const desktopCmd = hostDesktopCommand(
      client,
      (_name, _params, error) => error,
      undefined,
      () => "source-1",
    );
    const action = (async (name: string, params: Record<string, unknown>) => {
      const res = await desktopCmd(name as never, params as never);
      if (!res.ok) throw new Error(String(res.error?.message ?? res.error));
      return res.value;
    }) as unknown as Action;

    const project: Data = { id: "p1", state: { connected: true } };
    const threadRunning: Data = {
      id: "t1",
      executionConnected: true,
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          items: [
            { id: "tool-1", type: "dynamicToolCall", tool: "edit_files", status: "inProgress" },
          ],
        },
      ],
    };

    // t=0: 首次挂载读取到编辑前空摘要。
    renderHook(project, threadRunning, action);
    await vi.advanceTimersByTimeAsync(0);
    let current = renderHook(project, threadRunning, action);
    expect(current.files).toEqual([]);
    expect(current.git.info?.head).toBe("sha-pre-edit");
    expect(workbench).toHaveBeenCalledTimes(2);

    // t=200ms: 工具结算（仍在 info 2000ms / 旧 review 500ms 窗口内），必须绕过缓存读到编辑后改动。
    await vi.advanceTimersByTimeAsync(200);
    stage = "post-tool";
    const threadSettled: Data = {
      id: "t1",
      executionConnected: true,
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [
            { id: "tool-1", type: "dynamicToolCall", tool: "edit_files", status: "completed" },
          ],
        },
      ],
    };
    renderHook(project, threadSettled, action);
    await vi.advanceTimersByTimeAsync(0);
    current = renderHook(project, threadSettled, action);
    expect(current.files).toEqual([{ path: "a.ts", additions: 3, deletions: 1 }]);
    expect(current.additions).toBe(3);
    expect(current.deletions).toBe(1);
    expect(current.git.info?.head).toBe("sha-post-tool");
    expect(workbench).toHaveBeenCalledTimes(4);

    // t=300ms: 手动刷新，同样必须失效 workspace 缓存并重新读取最新改动。
    await vi.advanceTimersByTimeAsync(100);
    stage = "manual-refresh";
    current.refresh();
    renderHook(project, threadSettled, action);
    await vi.advanceTimersByTimeAsync(0);
    current = renderHook(project, threadSettled, action);
    expect(current.files).toEqual([{ path: "a.ts", additions: 5, deletions: 2 }]);
    expect(current.additions).toBe(5);
    expect(current.deletions).toBe(2);
    expect(current.git.info?.head).toBe("sha-manual-refresh");
    expect(workbench).toHaveBeenCalledTimes(6);

    disposeHostReadCache(client);
  });
});
