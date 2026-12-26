import { Button as MockButton } from "@areal/ui-web";
import {
  createElement,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ConversationComposer } from "./ConversationComposer.js";
import type { FeedbackNotice } from "./FeedbackNotice.js";
import { planModeOptions } from "./permissions.js";
import { readingViews } from "./readingViews.js";
import type { Action, Data } from "./services.js";

const hooks = vi.hoisted(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  });
  return {
    storage,
    states: new Map<number, unknown>(),
    refs: new Map<number, { current: unknown }>(),
    effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
    idIdx: 0,
    mounted: false,
    reset() {
      for (const effect of this.effects) effect.cleanup?.();
      this.states.clear();
      this.refs.clear();
      this.effects = [];
      this.stateIdx = 0;
      this.refIdx = 0;
      this.effectIdx = 0;
      this.idIdx = 0;
      this.mounted = false;
      this.storage.clear();
    },
  };
});

const observed = vi.hoisted(() => ({
  composer: undefined as ComponentProps<typeof ConversationComposer> | undefined,
  notices: [] as Array<{ key: string | null; props: ComponentProps<typeof FeedbackNotice> }>,
  buttons: [] as Array<{ children?: unknown; disabled?: boolean; onClick?: () => void }>,
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const effect = (fn: () => void | (() => void), deps?: unknown[]) => {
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
      hooks.effects[index] = { deps, cleanup };
    }
  };
  return {
    ...react,
    useId: () => `id-${hooks.idIdx++}`,
    useContext: (context: { _currentValue?: unknown }) => context._currentValue,
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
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
    useEffect: effect,
    useLayoutEffect: effect,
  };
});

vi.mock("./errors/autoReconcile.js", () => ({
  useAutoReconcile: () => {},
}));

vi.mock("./ConversationComposer.js", () => ({
  ConversationComposer: (props: ComponentProps<typeof ConversationComposer>) => {
    observed.composer = props;
    return createElement("div", null, props.topContent, props.leadingActions);
  },
}));

vi.mock("./FeedbackNotice.js", () => ({
  FeedbackNotice: () => null,
}));

vi.mock("@areal/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@areal/ui-web")>()),
  Button: () => null,
}));

vi.mock("./i18n/IntlProvider.js", () => ({
  UiMessageError: class extends Error {},
  useI18n: () => ({ t: (id: string) => id }),
}));

import { Composer, sending } from "./Composer.js";
import { FeedbackNotice as MockFeedbackNotice } from "./FeedbackNotice.js";
import { ConversationComposer as MockConversationComposer } from "./ConversationComposer.js";

function collectTree(node: ReactNode) {
  if (Array.isArray(node)) {
    for (const child of node) collectTree(child);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.type === MockFeedbackNotice) {
    const props = element.props as ComponentProps<typeof FeedbackNotice>;
    observed.notices.push({
      key: element.key,
      props: {
        transient: props.transient,
        tone: props.tone,
        requestId: props.requestId,
        message: props.message,
        detail: props.detail,
        id: props.id,
      },
    });
    return;
  }
  if (element.type === MockButton) {
    observed.buttons.push(
      element.props as { children?: unknown; disabled?: boolean; onClick?: () => void },
    );
    return;
  }
  if (element.type === MockConversationComposer) {
    const props = element.props as ComponentProps<typeof ConversationComposer>;
    observed.composer = props;
    collectTree(props.topContent);
    collectTree(props.leadingActions);
    return;
  }
  if (element.props && "children" in element.props) {
    collectTree(element.props.children as ReactNode);
  }
}

function createHarness(options?: {
  compactionRunning?: boolean;
  compactions?: number;
  unknownRequestId?: string;
  draftText?: string;
}) {
  const projectId = crypto.randomUUID();
  const threadId = "thread";
  const key = `areal-gui:draft:${projectId}:${threadId}`;
  const owner = JSON.stringify([projectId, threadId, false]);
  if (options?.draftText !== undefined) localStorage.setItem(key, options.draftText);
  if (options?.unknownRequestId) localStorage.setItem(`${key}:pending`, options.unknownRequestId);
  const config = { revision: 1, options: planModeOptions(false) };
  const thread: Data = {
    id: threadId,
    ...(options?.compactions !== undefined
      ? { contextCheckpoint: { compactions: options.compactions } }
      : {}),
    turns: [
      {
        id: "turn-1",
        status: "completed",
        configuration: config,
        items: [{ id: "answer", type: "agentMessage", text: "Ready" }],
        ...(options?.compactionRunning
          ? { trace: { activities: [{ id: "cmp-1", kind: "compaction", status: "running" }] } }
          : {}),
      },
    ],
  };
  const project: Data = {
    id: projectId,
    root: "/preview",
    models: [],
    pending: [],
    outcomes: {},
    configurations: { [threadId]: config },
    state: {
      connected: true,
      threads: { [threadId]: thread },
      interactions: {},
      queues: {},
    },
  };
  const action = vi.fn<Action>().mockResolvedValue({});
  const readAction = vi.fn<Action>().mockResolvedValue({});
  const render = () => {
    observed.composer = undefined;
    observed.notices = [];
    observed.buttons = [];
    hooks.mounted = true;
    hooks.stateIdx = 0;
    hooks.refIdx = 0;
    hooks.effectIdx = 0;
    hooks.idIdx = 0;
    const tree = Composer({
      project,
      thread,
      executionBlocked: false,
      action: action as Action,
      readAction: readAction as Action,
      onPanel: () => {},
      onNew: () => {},
    });
    collectTree(tree);
  };
  render();
  return { projectId, threadId, key, owner, project, thread, action, readAction, render };
}

beforeEach(() => {
  hooks.reset();
  observed.composer = undefined;
  observed.notices = [];
  observed.buttons = [];
});

afterEach(() => {
  hooks.reset();
});

describe("Composer compaction gating and manual compaction feedback", () => {
  it("keeps composer submittable via Queue and disables /compact while Core reports a running compaction activity", async () => {
    const h = createHarness({ compactionRunning: true, draftText: "message while compacting" });
    expect(observed.composer?.disabled).toBe(false);
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(observed.composer?.modelDisabled).toBe(true);
    expect(observed.composer?.submitDisabledReason).toBeUndefined();
    const compactEntry = observed.composer?.composerCatalog?.entries.find(
      (entry) => entry.value === "compact",
    );
    expect(compactEntry?.disabled).toBe(true);
    await observed.composer?.onSubmit?.("message while compacting");
    await vi.waitFor(() =>
      expect(h.action).toHaveBeenCalledWith(
        "send",
        expect.objectContaining({
          text: "message while compacting",
          enqueue: true,
        }),
      ),
    );
    readingViews.delete(h.owner);
  });

  it("degrades sending to Queue while /compact is in flight and surfaces completion, no-op, and error feedback", async () => {
    const h = createHarness({ compactions: 0, draftText: "draft" });
    let resolveCompact!: (value: Data) => void;
    h.action.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const compactEntry = observed.composer?.composerCatalog?.entries.find(
      (entry) => entry.value === "compact",
    );
    expect(compactEntry?.disabled).toBe(false);
    compactEntry?.run?.();
    h.render();
    expect(h.action).toHaveBeenCalledExactlyOnceWith("manage", {
      projectId: h.projectId,
      threadId: h.threadId,
      operation: "contextCompact",
    });
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(observed.composer?.modelDisabled).toBe(true);
    expect(observed.composer?.submitDisabledReason).toBeUndefined();
    expect(
      observed.composer?.composerCatalog?.entries.find((entry) => entry.value === "compact")
        ?.disabled,
    ).toBe(true);

    resolveCompact({ checkpoint: { compactions: 1 } });
    await vi.waitFor(() => {
      h.render();
      expect(observed.notices).toContainEqual(
        expect.objectContaining({
          props: expect.objectContaining({
            transient: true,
            tone: "info",
            message: "chat.compaction.completed",
          }),
        }),
      );
    });
    expect(observed.composer?.submitDisabled).toBe(false);

    h.thread.contextCheckpoint = { compactions: 1 };
    h.render();
    h.action.mockResolvedValueOnce({ checkpoint: { compactions: 1 } });
    observed.composer?.composerCatalog?.entries.find((entry) => entry.value === "compact")?.run?.();
    await vi.waitFor(() => {
      h.render();
      expect(observed.notices).toContainEqual(
        expect.objectContaining({
          props: expect.objectContaining({
            transient: true,
            tone: "info",
            message: "chat.compaction.noOp",
          }),
        }),
      );
    });

    h.action.mockRejectedValueOnce(new Error("compaction failed"));
    observed.composer?.composerCatalog?.entries.find((entry) => entry.value === "compact")?.run?.();
    await vi.waitFor(() => {
      h.render();
      expect(observed.notices).toContainEqual(
        expect.objectContaining({
          props: expect.objectContaining({
            transient: true,
            tone: "error",
          }),
        }),
      );
    });
    expect(sending.has(h.key)).toBe(false);
    readingViews.delete(h.owner);
  });
});

describe("Composer manual status check for unknown submissions", () => {
  it("shows checking state, surfaces pending/unresolved feedback on repeated clicks, reports errors, and never clears unknown", async () => {
    const h = createHarness({ unknownRequestId: "req-unknown", draftText: "preserved draft" });
    const checkButton = () =>
      observed.buttons.find(
        (button) =>
          button.children === "recovery.checkOriginal" ||
          button.children === "recovery.checkingOriginal",
      );
    expect(checkButton()?.children).toBe("recovery.checkOriginal");
    expect(checkButton()?.disabled).toBe(false);

    let resolvePending!: (value: Data) => void;
    h.readAction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );
    checkButton()?.onClick?.();
    h.render();
    expect(checkButton()?.children).toBe("recovery.checkingOriginal");
    expect(checkButton()?.disabled).toBe(true);

    resolvePending({ outcomes: { "req-unknown": { admissionState: "pending" } } });
    await vi.waitFor(() => {
      h.render();
      expect(checkButton()?.children).toBe("recovery.checkOriginal");
    });
    expect(checkButton()?.disabled).toBe(false);
    expect(localStorage.getItem(`${h.key}:pending`)).toBe("req-unknown");
    const pendingNotice = observed.notices.find((entry) => entry.props.requestId === "req-unknown");
    expect(pendingNotice?.props).toMatchObject({
      transient: true,
      tone: "warning",
      requestId: "req-unknown",
      message: "recovery.sendStillPending",
    });

    h.readAction.mockResolvedValueOnce({
      outcomes: { "req-unknown": { admissionState: "notFound" } },
    });
    checkButton()?.onClick?.();
    await vi.waitFor(() => {
      h.render();
      const notice = observed.notices.find((entry) => entry.props.requestId === "req-unknown");
      expect(notice?.props.message).toBe("recovery.sendUnresolved");
    });
    const firstNotFoundNotice = observed.notices.find(
      (entry) => entry.props.requestId === "req-unknown",
    );
    expect(firstNotFoundNotice?.key).not.toBe(pendingNotice?.key);
    expect(localStorage.getItem(`${h.key}:pending`)).toBe("req-unknown");

    h.readAction.mockResolvedValueOnce({
      outcomes: { "req-unknown": { admissionState: "notFound" } },
    });
    checkButton()?.onClick?.();
    await vi.waitFor(() => {
      h.render();
      const notice = observed.notices.find((entry) => entry.props.requestId === "req-unknown");
      expect(notice?.key).not.toBe(firstNotFoundNotice?.key);
    });
    expect(localStorage.getItem(`${h.key}:pending`)).toBe("req-unknown");

    h.readAction.mockRejectedValueOnce(new Error("reconcile transport failure"));
    checkButton()?.onClick?.();
    await vi.waitFor(() => {
      h.render();
      expect(observed.notices).toContainEqual(
        expect.objectContaining({
          props: expect.objectContaining({
            transient: true,
            tone: "error",
          }),
        }),
      );
    });
    expect(localStorage.getItem(`${h.key}:pending`)).toBe("req-unknown");
    readingViews.delete(h.owner);
  });
});
