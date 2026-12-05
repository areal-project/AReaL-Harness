import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import type { Action, Data } from "./services.js";

const hooks = vi.hoisted(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
  return {
    states: new Map<number, unknown>(),
    refs: new Map<number, { current: unknown }>(),
    effects: [] as Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>,
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
    mounted: false,
    reset() {
      for (const effect of this.effects) effect.cleanup?.();
      this.states.clear();
      this.refs.clear();
      this.effects = [];
      this.stateIdx = 0;
      this.refIdx = 0;
      this.effectIdx = 0;
      this.mounted = false;
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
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
        const prev = hooks.states.get(index);
        hooks.states.set(
          index,
          typeof next === "function" ? (next as (value: unknown) => unknown)(prev) : next,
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

import { ComposerWorkspaceContext } from "./ComposerWorkspaceContext.js";

afterEach(() => {
  hooks.reset();
});

function renderContext(props: {
  project: Data;
  threadId?: string;
  action?: Action;
  backendReady?: boolean;
  showBranch?: boolean;
  cloud?: boolean;
}) {
  hooks.mounted = true;
  hooks.stateIdx = 0;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale: "zh-CN", messages: catalogs["zh-CN"] },
      createElement(ComposerWorkspaceContext, {
        action: props.action ?? (vi.fn(async () => ({})) as unknown as Action),
        backendReady: props.backendReady ?? true,
        ...props,
      }),
    ),
  );
}

describe("ComposerWorkspaceContext", () => {
  it("preserves cached branch and worktree across idle hibernation and silent wake without showing status banners", async () => {
    const action = vi.fn(async () => ({
      git: true,
      branch: "feat/idle-hibernation",
      target: "wt-1",
      root: "/tmp/demo-wt",
    })) as unknown as Action;
    const baseProject: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: true, hostState: "ready" },
    };

    const pendingInfoHtml = renderContext({ project: baseProject, threadId: "t1", action });
    expect(pendingInfoHtml).not.toContain("读取工作区");
    expect(pendingInfoHtml).not.toContain("正在连接");
    await Promise.resolve();
    const connectedHtml = renderContext({ project: baseProject, threadId: "t1", action });
    expect(connectedHtml).toContain("feat/idle-hibernation");
    expect(connectedHtml).toContain("工作树");

    // 15 分钟空闲休眠（stopping -> stopped）：保留上次缓存的分支/worktree，不提示不可用或正在连接。
    const stoppingHtml = renderContext({
      project: { ...baseProject, state: { connected: false, hostState: "stopping" } },
      threadId: "t1",
      action,
    });
    expect(stoppingHtml).toContain("feat/idle-hibernation");
    expect(stoppingHtml).not.toContain("连接暂不可用");
    expect(stoppingHtml).not.toContain("正在连接");

    const stoppedHtml = renderContext({
      project: { ...baseProject, state: { connected: false, hostState: "stopped" } },
      threadId: "t1",
      action,
    });
    expect(stoppedHtml).toContain("feat/idle-hibernation");
    expect(stoppedHtml).not.toContain("连接暂不可用");
    expect(stoppedHtml).not.toContain("正在连接");

    // 静默输入预热（starting）：仍然保留分支显示，无闪烁。
    const startingHtml = renderContext({
      project: { ...baseProject, state: { connected: false, hostState: "starting" } },
      threadId: "t1",
      action,
    });
    expect(startingHtml).toContain("feat/idle-hibernation");
    expect(startingHtml).not.toContain("正在连接");
    expect(startingHtml).not.toContain("连接暂不可用");
  });

  it("quietly omits routine connecting and reading status across all non-fault transition states", () => {
    for (const hostState of ["stopped", "stopping", "starting", "ready", undefined] as const) {
      hooks.reset();
      const html = renderContext({
        project: {
          id: "p-transition",
          root: "/tmp/cold",
          state: { connected: false, ...(hostState ? { hostState } : {}) },
        },
      });
      expect(html).not.toContain("正在连接");
      expect(html).not.toContain("读取工作区");
      expect(html).not.toContain("连接暂不可用");
      expect(html).not.toContain("重新连接项目");
    }

    hooks.reset();
    const initialStartupHtml = renderContext({
      project: {
        id: "p6",
        root: "/tmp/initial",
        state: { connected: false, hostState: "starting" },
      },
      threadId: "t-empty",
    });
    expect(initialStartupHtml).not.toContain("正在连接");
    expect(initialStartupHtml).not.toContain("连接暂不可用");
    expect(initialStartupHtml).not.toContain("重新连接项目");
  });

  it("shows an actionable unavailable reconnect prompt for explicit stop or genuine faults", () => {
    const suppressedHtml = renderContext({
      project: {
        id: "p3",
        root: "/tmp/stopped",
        scheduling: { suppressed: true },
        state: { connected: false, hostState: "stopped" },
      },
    });
    expect(suppressedHtml).toContain("连接暂不可用");
    expect(suppressedHtml).toContain("重新连接项目");
    expect(suppressedHtml).toContain("text-destructive");

    hooks.reset();
    const erroredHtml = renderContext({
      project: {
        id: "p4",
        root: "/tmp/errored",
        error: "Core 启动失败",
        state: { connected: false, hostState: "stopped" },
      },
    });
    expect(erroredHtml).toContain("连接暂不可用");
    expect(erroredHtml).toContain("重新连接项目");
    expect(erroredHtml).toContain("text-destructive");

    hooks.reset();
    const unavailableHtml = renderContext({
      project: {
        id: "p5",
        root: "/tmp/unavailable",
        state: { connected: false, hostState: "unavailable" },
      },
    });
    expect(unavailableHtml).toContain("连接暂不可用");
    expect(unavailableHtml).toContain("重新连接项目");
    expect(unavailableHtml).toContain("text-destructive");
  });

  it.each([false, true])(
    "offers explicit reconnect when scheduling is suppressed, connected=%s",
    (connected) => {
      const html = renderContext({
        project: {
          id: "p",
          root: "/tmp/p",
          scheduling: { suppressed: true },
          state: { connected },
        },
        backendReady: true,
        action: vi.fn() as unknown as Action,
      });
      expect(html).toContain("重新连接项目");
    },
  );
});

it("merges another window's model effort and follows storage updates in an open composer", async () => {
  const { useDraftComposerState } = await import("./draftComposerState.js");
  const values = new Map<string, string>();
  const previous = globalThis.localStorage;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  let snapshot: ReturnType<typeof useDraftComposerState>;
  function Draft() {
    snapshot = useDraftComposerState("draft", { current: null }, "ask");
    return null;
  }
  const render = () => {
    hooks.mounted = true;
    hooks.stateIdx = hooks.refIdx = hooks.effectIdx = 0;
    renderToStaticMarkup(createElement(Draft));
    return snapshot;
  };
  const key = "areal-gui:model-efforts";
  try {
    const open = render();
    values.set(key, JSON.stringify({ other: "low" }));
    open.rememberModelEffort("first", "high");
    expect(JSON.parse(values.get(key)!)).toEqual({ other: "low", first: "high" });
    values.set(key, JSON.stringify({ other: "medium", first: "high" }));
    window.dispatchEvent(Object.assign(new Event("storage"), { key }));
    expect(render().savedModelEfforts).toEqual({ other: "medium", first: "high" });
  } finally {
    vi.stubGlobal("localStorage", previous);
  }
});
