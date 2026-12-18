import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { indexThreadFindMatches } from "./messages/threadFindIndex.js";
import { PlatformReadProvider } from "./PlatformReadContext.js";
import { useConversationHistory } from "./ConversationHistory.js";
import type { Action, PlatformReadServices } from "./services.js";

const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
const stateWrites = vi.hoisted(() => [] as unknown[]);
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const [value, setValue] = actual.useState(initial);
      return [
        value,
        (next: T | ((prev: T) => T)) => {
          stateWrites.push(next);
          return setValue(next);
        },
      ] as const;
    },
    useEffect: (effect: () => void | (() => void)) => {
      effects.push(effect);
    },
  };
});
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("@areal/ui-web", () => ({
  Button: () => null,
  DelayedVisible: ({ children }: { children: unknown }) => children,
  TitleTooltip: ({ children }: { children: unknown }) => children,
}));

vi.mock("./ApprovalRequest.js", () => ({ ApprovalRequest: () => null }));
vi.mock("./AskUserQuestion.js", () => ({ AskUserQuestion: () => null }));

beforeEach(() => {
  effects.length = 0;
  stateWrites.length = 0;
  vi.stubGlobal("window", { setInterval: () => 1, clearInterval: () => {} });
});

describe("conversation history ownership", () => {
  it("waits for a cached Host conversation to become fresh before acquiring its history", async () => {
    const reads = {
      acquire: vi.fn().mockRejectedValue(new Error("Conversation unavailable")),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as PlatformReadServices;
    const thread = {
      id: "selected",
      displayHistory: { supported: true, viewGeneration: "cached", freshness: "stale" },
    };
    function View() {
      useConversationHistory("project", thread, vi.fn() as Action);
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(View) }),
    );
    const cleanups = effects.map((effect) => effect());
    await Promise.resolve();
    expect(reads.acquire).not.toHaveBeenCalled();
    cleanups.forEach((cleanup) => cleanup?.());
  });

  it("keeps the selected Host thread on Host reads", async () => {
    const reads = {
      acquire: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as PlatformReadServices;
    const action = vi.fn().mockResolvedValue({});
    function View() {
      useConversationHistory(
        "project",
        { id: "selected", displayHistory: { supported: true, viewGeneration: "host" } },
        action as Action,
      );
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(View) }),
    );
    const cleanups = effects.map((effect) => effect());
    await vi.waitFor(() => expect(reads.acquire).toHaveBeenCalledWith(expect.any(String), "host"));
    expect(action).not.toHaveBeenCalled();
    cleanups.forEach((cleanup) => cleanup?.());
  });

  it("uses the auxiliary Run's Host generation for paging and release", async () => {
    const reads = {
      acquire: vi.fn().mockResolvedValue(undefined),
      loadOlder: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as PlatformReadServices;
    const thread = {
      id: "run-thread",
      displayHistory: { supported: true, viewGeneration: "run-observation" },
    };
    let history!: ReturnType<typeof useConversationHistory>;
    function RunView() {
      history = useConversationHistory("project", thread, vi.fn() as Action);
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(RunView) }),
    );
    const cleanups = effects.map((effect) => effect());
    await vi.waitFor(() =>
      expect(reads.acquire).toHaveBeenCalledWith(expect.any(String), "run-observation"),
    );
    await history.load(undefined, "older");
    expect(reads.loadOlder).toHaveBeenCalledWith("older", "run-observation");
    cleanups.forEach((cleanup) => cleanup?.());
    expect(reads.release).toHaveBeenCalledWith(expect.any(String), "run-observation");
  });

  it("preserves the failed gap pageId on history failure so retry reloads the same gap", async () => {
    const reads = {
      acquire: vi.fn().mockResolvedValue(undefined),
      loadOlder: vi.fn().mockRejectedValue(new Error("transient read failure")),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as PlatformReadServices;
    const thread = {
      id: "selected",
      displayHistory: { supported: true, viewGeneration: "host" },
    };
    let history!: ReturnType<typeof useConversationHistory>;
    function View() {
      history = useConversationHistory("project", thread, vi.fn() as Action);
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(View) }),
    );
    const ok = await history.load(undefined, "gap-page-4");
    expect(ok).toBe(false);
    expect(stateWrites.at(-1)).toMatchObject({
      pageId: "gap-page-4",
      message: "chat.history.loadFailed",
    });
  });
});

describe("Find preview hydration", () => {
  function pendingRead() {
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((_, fail) => {
      reject = fail;
    });
    return { promise, reject };
  }
  function mountFind(
    loadItem: PlatformReadServices["loadItem"],
    items: Record<string, unknown>[],
    searching = true,
  ) {
    const reads = { loadItem } as PlatformReadServices;
    const thread = { id: "selected", turns: [{ id: "turn", status: "completed", items }] };
    let history!: ReturnType<typeof useConversationHistory>;
    function View() {
      history = useConversationHistory("project", thread, vi.fn() as Action, searching);
      return null;
    }
    renderToStaticMarkup(
      createElement(PlatformReadProvider, { reads, children: createElement(View) }),
    );
    const start = () => {
      const cleanup = effects.map((effect) => effect());
      return () => cleanup.forEach((fn) => fn?.());
    };
    return { history, start, thread };
  }
  const preview = (id: string) => ({
    id,
    type: "historyDeferred",
    originalType: "dynamicToolCall",
    totalBytes: 2048,
  });
  it("does not read previews while Find is inactive", () => {
    const load = vi.fn();
    mountFind(load, [preview("tool")], false).start();
    expect(load).not.toHaveBeenCalled();
  });
  it.each([true, false])("finds both matches with existing prose = %s", async (prose) => {
    const items = [
      prose
        ? { id: "a", type: "agentMessage", text: "needle", phase: "final_answer" }
        : preview("a"),
      preview("b"),
    ];
    const load = vi.fn(async (id: string) => {
      Object.assign(
        items.find((i) => i.id === id)!,
        {
          type: "dynamicToolCall",
          tool: "fs_create",
          status: "completed",
          arguments: { text: "needle" },
        },
      );
    });
    const { thread, start } = mountFind(load, items);
    start();
    await vi.waitFor(() =>
      expect(indexThreadFindMatches(thread.turns, "needle").matches.map((m) => m.itemId)).toEqual([
        "a",
        "b",
      ]),
    );
    expect(load).toHaveBeenCalledTimes(prose ? 1 : 2);
  });
  it("joins a pending preview on reopen, skips failed previews and leaves history errors untouched", async () => {
    const pending = pendingRead();
    const load = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    const { start, history } = mountFind(load, [preview("a"), preview("b")]);
    start()();
    start();
    expect(load).toHaveBeenCalledTimes(1);
    pending.reject(new Error("offline"));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load.mock.calls.map((c) => c[0])).toEqual(["b", "a"]);
    expect(stateWrites).toEqual([]);
    expect(history.failure).toBeUndefined();
  });
  it("shares an in-flight read with explicit expansion and preserves its retry error", async () => {
    const pending = pendingRead();
    const load = vi.fn(() => pending.promise);
    const { start, history } = mountFind(load, [preview("tool")]);
    start();
    const result = history.load("tool");
    pending.reject(new Error("offline"));
    expect(await result).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(stateWrites.at(-1)).toMatchObject({
      itemId: "tool",
      message: "chat.history.loadFailed",
    });
  });
});
