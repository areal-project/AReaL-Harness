import { createElement, type ChangeEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { UserFeedback } from "./UserFeedback.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import {
  MAX_ENTRIES_PER_OWNER,
  MAX_OWNERS,
  TurnUiStateStore,
} from "./messages/turnUiStateStore.js";
import { turnResourceCache } from "./messages/turnResourceCache.js";
import type { Action, Data } from "./services.js";

const hooks = vi.hoisted(() => ({
  enabled: false,
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
  buttons: new Map<string, (event?: { currentTarget: unknown }) => void>(),
  textareas: new Map<number, (event: ChangeEvent<HTMLTextAreaElement>) => void>(),
}));

vi.hoisted(() => {
  vi.stubGlobal("document", { body: {}, querySelector: () => null });
});

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useRef: <T,>(initial: T) => {
      if (!hooks.enabled) return actual.useRef(initial);
      const key = hooks.cursor++;
      if (!(key in hooks.slots)) hooks.slots[key] = { current: initial };
      return hooks.slots[key] as { current: T };
    },
    useState: <T,>(initial: T | (() => T)) => {
      if (!hooks.enabled) return actual.useState(initial);
      const key = hooks.cursor++;
      if (!(key in hooks.slots)) {
        hooks.slots[key] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      return [
        hooks.slots[key] as T,
        (value: T | ((prev: T) => T)) => {
          hooks.slots[key] =
            typeof value === "function" ? (value as (prev: T) => T)(hooks.slots[key] as T) : value;
        },
      ] as const;
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.enabled) return actual.useEffect(effect, deps);
      const key = hooks.cursor++;
      const previous = hooks.slots[key] as unknown[] | undefined;
      if (!deps || !previous || deps.some((value, index) => !Object.is(value, previous[index]))) {
        hooks.slots[key] = deps ?? [];
        hooks.effects.push(() => {
          hooks.cleanups.get(key)?.();
          hooks.cleanups.delete(key);
          const cleanup = effect();
          if (cleanup) hooks.cleanups.set(key, cleanup);
        });
      }
    },
    useLayoutEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.enabled) return actual.useLayoutEffect(effect, deps);
      const key = hooks.cursor++;
      hooks.slots[key] = deps ?? [];
    },
  };
});

vi.mock("@areal/ui-web", async (original) => {
  const actual = await original<typeof import("@areal/ui-web")>();
  const textOf = (node: ReactNode): string => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    return "";
  };
  return {
    ...actual,
    Button: (props: Record<string, unknown> & { children?: ReactNode }) => {
      if (hooks.enabled && typeof props.onClick === "function") {
        const key =
          typeof props["aria-label"] === "string"
            ? props["aria-label"]
            : textOf(props.children).trim();
        if (key) {
          hooks.buttons.set(key, props.onClick as (event?: { currentTarget: unknown }) => void);
        }
      }
      return createElement(
        "button",
        {
          type: (props.type as string | undefined) ?? "button",
          "aria-label": props["aria-label"] as string | undefined,
          "aria-pressed": props["aria-pressed"] as boolean | undefined,
          disabled: props.disabled as boolean | undefined,
        },
        props.children,
      );
    },
    Textarea: (props: Record<string, unknown>) => {
      if (hooks.enabled && typeof props.onChange === "function" && typeof props.rows === "number") {
        hooks.textareas.set(
          props.rows,
          props.onChange as (event: ChangeEvent<HTMLTextAreaElement>) => void,
        );
      }
      return createElement("textarea", {
        rows: props.rows as number | undefined,
        value: props.value as string | undefined,
        readOnly: true,
      });
    },
  };
});

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));
vi.mock("./user-feedback-status.js", () => ({
  useFeedbackAvailability: () => ({
    supported: true,
    enabled: true,
    connected: true,
    opted_in: true,
  }),
}));
vi.mock("./components/ai-elements/message.js", () => ({
  MessageResponse: ({ children }: { children: string }) => createElement("div", null, children),
}));
vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

const project: Data = {
  id: "proj-1",
  core: { connectionGeneration: "gen-1", features: { sidePreview: true } },
  state: { connected: true, threads: {} },
  desktopCapabilities: { currentCommands: true },
};
const thread: Data = { id: "thread-1", conversation: { kind: "main" } };
const turn: Data = { id: "turn-7", status: "completed" };
const item: Data = { id: "msg-7", type: "agentMessage", text: "Answer" };

afterEach(() => {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
  hooks.effects.length = 0;
  hooks.slots.length = 0;
  hooks.buttons.clear();
  hooks.textareas.clear();
  hooks.cursor = 0;
  hooks.enabled = false;
  vi.useRealTimers();
  turnResourceCache.clear();
});

describe("UserFeedback draft leases and resource cache", () => {
  it("hydrates dirty feedback draft from lease-protected store even after LRU eviction floods", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify([project.id, thread.id]);
    const draftKey = `user-feedback:${project.id}:${thread.id}:${turn.id}:${item.id}`;

    store.setDraft("main", ownerKey, draftKey, {
      draft: { id: "fb-1", rating: "down", state: "draft" },
      rating: "down",
      reason: "Unsaved user critique preserved across virtual unmount",
      analysis: "",
      followup: "",
      lastAnswer: "",
      open: true,
      dirty: true,
    });

    // Flood UI state entries and owners to verify draft lease is completely immune to LRU eviction.
    for (let i = 0; i < MAX_ENTRIES_PER_OWNER + 50; i += 1) {
      store.setEntry("main", ownerKey, `noise-${i}`, i);
    }
    for (let i = 0; i < MAX_OWNERS + 4; i += 1) {
      store.setEntry("main", `other-owner-${i}`, "k", true);
    }
    expect(store.hasDraft("main", ownerKey, draftKey)).toBe(true);

    const action = vi.fn() as unknown as Action;
    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        {
          value: {
            viewId: "main",
            ownerKey,
            connectionId: "conn-1",
            generation: "gen-1",
            uiStateStore: store,
          },
        },
        createElement(UserFeedback, {
          project,
          thread,
          turn,
          item,
          action,
          dark: false,
        }),
      ),
    );

    expect(html).toContain('data-open="true"');
    expect(html).toContain("Unsaved user critique preserved across virtual unmount");
    expect(html).toContain("哪里需要改进？");
    expect(action).not.toHaveBeenCalled();

    // Disposing owner cleanly releases the protected draft lease.
    store.disposeOwner("main", ownerKey);
    expect(store.hasDraft("main", ownerKey, draftKey)).toBe(false);
  });

  it("preserves submissionUnknown retry state across closed portal remount", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify([project.id, thread.id]);
    const draftKey = `user-feedback:${project.id}:${thread.id}:${turn.id}:${item.id}`;

    store.setDraft("main", ownerKey, draftKey, {
      draft: { id: "fb-unknown", rating: "up", state: "draft", submissionUnknown: true },
      rating: "up",
      reason: "Great explanation",
      analysis: "",
      followup: "",
      lastAnswer: "",
      open: true,
      dirty: true,
    });

    const html = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, uiStateStore: store } },
        createElement(UserFeedback, {
          project,
          thread,
          turn,
          item,
          action: vi.fn() as unknown as Action,
          dark: false,
        }),
      ),
    );
    expect(html).toContain("重试原评价");
    expect(html).toContain("Great explanation");
  });

  it("issues zero submits while opening downvote and editing reason/analysis, then submits edited payload once on explicit confirmation", async () => {
    vi.useFakeTimers();
    hooks.enabled = true;
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify([project.id, thread.id]);
    const calls: Array<{ name: string; params: Data }> = [];
    const liveProject: Data = {
      ...project,
      state: { connected: true, threads: {} },
    };

    const action = vi.fn(async (name: string, params: Data) => {
      calls.push({ name, params: structuredClone(params) });
      if (name === "feedback" && params.operation === "prepare") {
        return {
          id: "fb-down-1",
          rating: params.rating,
          state: "draft",
          reason: "",
          analysis: "",
          closed: false,
        };
      }
      if (name === "feedback" && params.operation === "draft") {
        return {
          id: params.id,
          rating: params.rating,
          state: "draft",
          reason: params.reason,
          analysis: params.analysis,
          closed: false,
        };
      }
      if (name === "feedback" && params.operation === "refine") {
        return {
          id: params.id,
          rating: params.rating,
          state: "draft",
          reason: params.reason,
          analysis: params.analysis,
          sideThreadId: "side-fb-1",
          closed: false,
        };
      }
      if (name === "feedback" && params.operation === "submit") {
        return {
          id: params.id,
          rating: params.rating,
          state: "submitted",
          reason: params.reason,
          analysis: params.analysis,
          closed: false,
        };
      }
      return {};
    }) as unknown as Action;

    const renderView = () => {
      hooks.cursor = 0;
      hooks.buttons.clear();
      hooks.textareas.clear();
      const html = renderToStaticMarkup(
        createElement(
          TurnTranscriptProvider,
          {
            value: {
              viewId: "main",
              ownerKey,
              connectionId: "conn-1",
              generation: "gen-1",
              uiStateStore: store,
            },
          },
          createElement(UserFeedback, {
            project: liveProject,
            thread,
            turn,
            item,
            action,
            dark: false,
          }),
        ),
      );
      while (hooks.effects.length > 0) {
        hooks.effects.shift()?.();
      }
      return html;
    };

    const submitCalls = () =>
      calls.filter((entry) => entry.name === "feedback" && entry.params.operation === "submit");

    // 1. 初始渲染并点击“点踩”，只准备草稿不发布。
    expect(renderView()).toContain('data-open="false"');
    const downvote = hooks.buttons.get("点踩");
    expect(downvote).toBeTypeOf("function");
    await downvote?.({ currentTarget: null });
    const openHtml = renderView();
    expect(openHtml).toContain('data-open="true"');
    expect(openHtml).toContain('aria-label="点踩反馈"');
    expect(submitCalls()).toHaveLength(0);

    // 2. 编辑“你的理由”并推进草稿防抖定时器，仍不得触发 submit。
    const reasonChange = hooks.textareas.get(3);
    expect(reasonChange).toBeTypeOf("function");
    reasonChange?.({
      target: { value: "没有确认旧接口是否兼容，希望指出待验证项。" },
    } as ChangeEvent<HTMLTextAreaElement>);
    renderView();
    await vi.advanceTimersByTimeAsync(400);
    expect(submitCalls()).toHaveLength(0);

    // 3. 触发“Agent 润色”并让独立润色线程返回草稿分析，依然零 submit。
    const refineButton = hooks.buttons.get("Agent 润色");
    expect(refineButton).toBeTypeOf("function");
    await refineButton?.();
    liveProject.state.threads["side-fb-1"] = {
      id: "side-fb-1",
      turns: [
        {
          id: "side-turn-1",
          status: "completed",
          items: [
            {
              id: "side-ans-1",
              type: "agentMessage",
              phase: "final_answer",
              text: "兼容性尚未验证，需补充旧接口检查。",
            },
          ],
        },
      ],
    };
    renderView();
    const polishedHtml = renderView();
    expect(polishedHtml).toContain("兼容性尚未验证，需补充旧接口检查。");
    expect(submitCalls()).toHaveLength(0);

    // 4. 修改“提交的分析”，确认提交前依然零 submit。
    const analysisChange = hooks.textareas.get(5);
    expect(analysisChange).toBeTypeOf("function");
    analysisChange?.({
      target: { value: "我确认：兼容性需要单独验证，不能只报告新接口已完成。" },
    } as ChangeEvent<HTMLTextAreaElement>);
    renderView();
    await vi.advanceTimersByTimeAsync(400);
    expect(submitCalls()).toHaveLength(0);

    // 5. 显式点击“提交评价”后仅发送一次 submit，且携带编辑后的 rating 与 analysis。
    const submitButton = hooks.buttons.get("提交评价");
    expect(submitButton).toBeTypeOf("function");
    await submitButton?.();
    const closedHtml = renderView();
    expect(closedHtml).toContain('data-open="false"');

    const sent = submitCalls();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params).toMatchObject({
      operation: "submit",
      id: "fb-down-1",
      rating: "down",
      reason: "没有确认旧接口是否兼容，希望指出待验证项。",
      analysis: "我确认：兼容性需要单独验证，不能只报告新接口已完成。",
    });
  });
});
