import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Action, Data } from "../services.js";

const hooks = vi.hoisted(() => ({
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>,
  refIdx: 0,
  effectIdx: 0,
  mounted: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.refs.clear();
    this.effects = [];
    this.refIdx = 0;
    this.effectIdx = 0;
    this.mounted = false;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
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

import { useSilentHibernatePrewarm } from "./useSilentHibernatePrewarm.js";

afterEach(() => {
  hooks.reset();
});

function runHook(props: Parameters<typeof useSilentHibernatePrewarm>[0]) {
  hooks.mounted = true;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  let warming = false;
  function Harness() {
    warming = useSilentHibernatePrewarm(props);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return warming;
}

function createActionSpy() {
  const spy = vi.fn(async (_name: string, _params: unknown) => ({}));
  return { spy, action: spy as unknown as Action };
}

describe("useSilentHibernatePrewarm", () => {
  it("does not wake Core when an untouched draft is already in the composer as the project hibernates", () => {
    const { spy, action } = createActionSpy();
    const connectedProject: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: true, hostState: "ready" },
    };
    const hibernatedProject: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped" },
    };

    expect(
      runHook({ project: connectedProject, threadId: "t1", text: "unsent draft", action }),
    ).toBe(false);
    // 15 分钟空闲休眠，输入框里的旧草稿没动，不能自动唤醒。
    expect(
      runHook({ project: hibernatedProject, threadId: "t1", text: "unsent draft", action }),
    ).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("wakes Core once on active non-empty typing, stays warming through starting, and resets after reconnect", () => {
    const { spy, action } = createActionSpy();
    const hibernated: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped" },
    };

    // 初始空草稿不唤醒。
    expect(runHook({ project: hibernated, threadId: "t1", text: "", action })).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    // 仅输入空白字符不唤醒。
    expect(runHook({ project: hibernated, threadId: "t1", text: "   ", action })).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    // 键入非空文本 -> 静默 connect（保留 threadId 以便工作树命中真实执行项目，不带 resumeScheduling）。
    runHook({ project: hibernated, threadId: "t1", text: "h", action });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1", threadId: "t1" });

    // 继续打字不会重复触发 connect，且在 starting 阶段维持 warming 状态。
    const starting: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "starting" },
    };
    expect(runHook({ project: starting, threadId: "t1", text: "hello", action })).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);

    // 恢复连接后清除本轮标记；再次进入休眠并编辑时允许再次静默预热。
    const connected: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: true, hostState: "ready" },
    };
    expect(runHook({ project: connected, threadId: "t1", text: "", action })).toBe(false);

    expect(runHook({ project: hibernated, threadId: "t1", text: "", action })).toBe(false);
    runHook({ project: hibernated, threadId: "t1", text: "next", action });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("prewarms paused projects once but never disabled/read-only composers", () => {
    const { spy, action } = createActionSpy();
    const suppressed: Data = {
      id: "p1",
      root: "/tmp/demo",
      scheduling: { suppressed: true },
      state: { connected: false, hostState: "stopped" },
    };

    runHook({ project: suppressed, threadId: "t1", text: "", action });
    runHook({ project: suppressed, threadId: "t1", text: "hello", action });
    runHook({ project: suppressed, threadId: "t1", text: "hello!", action });
    expect(spy).toHaveBeenCalledOnce();
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1", threadId: "t1" });
    spy.mockClear();

    hooks.reset();
    const hibernated: Data = {
      id: "p2",
      root: "/tmp/demo2",
      state: { connected: false, hostState: "stopped" },
    };
    runHook({ project: hibernated, threadId: "t1", text: "", action, enabled: false });
    runHook({ project: hibernated, threadId: "t1", text: "hello", action, enabled: false });
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not trigger prewarm when switching to another thread that already has a saved draft", () => {
    const { spy, action } = createActionSpy();
    const hibernated: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped" },
    };

    runHook({ project: hibernated, threadId: "t1", text: "", action });
    runHook({ project: hibernated, threadId: "t2", text: "saved draft on t2", action });
    expect(spy).not.toHaveBeenCalled();

    runHook({ project: hibernated, threadId: "t2", text: "saved draft on t2!", action });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1", threadId: "t2" });
  });

  it("omits threadId when prewarming a draft without a thread", () => {
    const { spy, action } = createActionSpy();
    const hibernated: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped" },
    };

    runHook({ project: hibernated, text: "", action });
    runHook({ project: hibernated, text: "draft", action });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1" });
  });

  it("prewarms immediately on hibernated draft entry without resumeScheduling (#307) and never auto-wakes after idle hibernation", () => {
    const { spy, action } = createActionSpy();
    const hibernatedPaused: Data = {
      id: "p1",
      root: "/tmp/demo",
      scheduling: { suppressed: true },
      state: { connected: false, hostState: "stopped" },
    };

    // 新建对话进入原本已休眠（含暂停调度）的项目时立即静默预热，绝不带 resumeScheduling。
    runHook({
      project: hibernatedPaused,
      threadId: "new",
      text: "",
      action,
      prewarmOnEntry: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1", threadId: "new" });
    expect((spy.mock.calls[0]?.[1] as Record<string, unknown>)?.resumeScheduling).toBeUndefined();

    // 恢复连接后若项目再次进入空闲休眠，停留在同一草稿视图上不得自动唤醒（保留空闲回收契约）。
    const connected: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: true, hostState: "ready" },
    };
    runHook({ project: connected, threadId: "new", text: "", action, prewarmOnEntry: true });
    runHook({ project: hibernatedPaused, threadId: "new", text: "", action, prewarmOnEntry: true });
    expect(spy).toHaveBeenCalledTimes(1);

    // 用户再次聚焦输入框时才触发静默预热，且后续打字单飞去重不重复 connect。
    runHook({
      project: hibernatedPaused,
      threadId: "new",
      text: "",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    expect(spy).toHaveBeenCalledTimes(2);
    runHook({
      project: hibernatedPaused,
      threadId: "new",
      text: "hello",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("prewarms a hibernated thread on composer focus before any keystroke while staying inert on passive browse", () => {
    const { spy, action } = createActionSpy();
    const hibernated: Data = {
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped" },
    };

    // 被动打开持久化历史（未聚焦输入框）不触发预热。
    expect(runHook({ project: hibernated, threadId: "t1", text: "", action, focusSignal: 0 })).toBe(
      false,
    );
    expect(spy).not.toHaveBeenCalled();

    // 聚焦输入框立即静默预热（无需等到打字）。
    runHook({ project: hibernated, threadId: "t1", text: "", action, focusSignal: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("connect", { projectId: "p1", threadId: "t1" });

    // 随后打字不会重复触发 connect。
    runHook({ project: hibernated, threadId: "t1", text: "stale-1", action, focusSignal: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not repeat connect on unchanged stopped draft snapshots after rejection until fresh user interaction", async () => {
    const spy = vi.fn(async (_name: string, _params: unknown) => {
      throw new Error("CONNECT_FAILED");
    });
    const action = spy as unknown as Action;
    const snapshot = (rev: number): Data => ({
      id: "p1",
      root: "/tmp/demo",
      state: { connected: false, hostState: "stopped", revision: rev },
    });

    // 4 次未发生用户交互的 stopped 草稿快照到达且首次 connect 拒绝：仅派发 1 次 connect，不循环重试。
    for (let i = 1; i <= 4; i += 1) {
      runHook({
        project: snapshot(i),
        threadId: "new",
        text: "",
        action,
        prewarmOnEntry: true,
        focusSignal: 0,
      });
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(spy).toHaveBeenCalledTimes(1);

    // 显式聚焦或键入非空内容等新用户交互仍可触发一次新的 connect。
    runHook({
      project: snapshot(5),
      threadId: "new",
      text: "",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(2);

    // 聚焦后继续收到未变化快照不重复 connect，直到再次打字或切换项目。
    runHook({
      project: snapshot(6),
      threadId: "new",
      text: "",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    expect(spy).toHaveBeenCalledTimes(2);

    runHook({
      project: snapshot(7),
      threadId: "new",
      text: "hi",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(3);

    // 切换到另一个休眠项目草稿时，新作用域正常触发入场预热。
    runHook({
      project: { id: "p2", root: "/tmp/demo2", state: { connected: false, hostState: "stopped" } },
      threadId: "new",
      text: "",
      action,
      prewarmOnEntry: true,
      focusSignal: 1,
    });
    expect(spy).toHaveBeenCalledTimes(4);
  });
});
