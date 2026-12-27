import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { Action, Data } from "./services.js";
import { useSideChatTabs } from "./useSideChatTabs.js";

// 无 DOM 的 hook 调度器让回执推送与请求响应可以按指定顺序交错。
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as (() => void)[],
}));
vi.mock("react", () => ({
  useRef: (value: unknown) => {
    const index = hooks.cursor++;
    return (hooks.slots[index] ??= { current: value });
  },
  useState: (value: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = value;
    return [
      hooks.slots[index],
      (next: unknown) => {
        const value = typeof next === "function" ? next(hooks.slots[index]) : next;
        if (!Object.is(value, hooks.slots[index])) hooks.dirty = true;
        hooks.slots[index] = value;
      },
    ];
  },
  useEffect: (effect: () => void, deps: unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as unknown[] | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
      hooks.slots[index] = deps;
      hooks.effects.push(effect);
    }
  },
}));
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("./Composer.js", () => ({ attachmentDrafts: new Map(), attachmentErrors: new Map() }));
vi.mock("./composerDraftStorage.js", () => ({
  registerTransientComposer() {},
  forgetTransientComposer() {},
}));
vi.mock("./conversationSelectionReference.js", () => ({
  clearConversationSelections() {},
  conversationSelectionScope() {},
}));

const original = "ac15ee9c-0a56-42a7-8db4-d2a316fc872b";
const operation = { requestId: original, method: "areal/side/create", target: { kind: "project" } };
const pending = {
  method: operation.method,
  params: { requestId: original, sourceThreadId: "parent" },
  operation,
  awaitingResponse: false,
};
const project = (): Data => ({ id: "project", pending: [pending], outcomes: {} });
function RenderSideChatTabs(action: Action, projects: Data[], connection?: string) {
  return useSideChatTabs(action, projects, connection);
}
function render(action: Action, projects: Data[], connection?: string) {
  let result: ReturnType<typeof useSideChatTabs>;
  for (let turn = 0; turn < 10; turn++) {
    hooks.cursor = 0;
    hooks.dirty = false;
    result = RenderSideChatTabs(action, projects, connection);
    for (const effect of hooks.effects.splice(0)) effect();
    if (!hooks.dirty) return result;
  }
  throw new Error("Hook did not settle");
}
beforeEach(() => {
  hooks.slots = [];
  hooks.effects = [];
  hooks.cursor = 0;
});

it("recovers the original conflicting request instead of the new attempted creation", async () => {
  const action = vi.fn(async (_name, request) => {
    if (request.operation === "create")
      throw Object.assign(new Error("unknown"), {
        submissionUnknown: true,
        requestId: original,
        outcome: { kind: "unconfirmed", operation },
      });
    return { confirmed: true, requestId: original, threadId: "child" };
  }) as unknown as Action;
  const projects = [{ id: "project", pending: [], outcomes: {} }];
  let state = render(action, projects);
  await expect(state.create("project", "parent")).rejects.toThrow("unknown");
  state = render(action, projects);
  expect(state.pendingCreation("project", "parent")?.requestId).toBe(original);
  await state.recoverCreation("project", "parent");
  expect(vi.mocked(action).mock.calls[1]?.[1]).toMatchObject({
    operation: "recover",
    requestId: original,
  });
  state = render(action, projects);
  expect(state.pendingCreation("project", "parent")).toBeUndefined();
  expect(state.tabs.map((tab) => tab.childId)).toEqual(["child"]);
});

it("does not report an existing pending creation as a duplicate failure", async () => {
  const action = vi.fn(async (_name, request) => {
    expect(request).toMatchObject({
      operation: "recover",
      method: "areal/side/create",
      requestId: original,
    });
    return { confirmed: false, requestId: original };
  }) as unknown as Action;
  let state = render(action, [project()]);

  await expect(state.create("project", "parent", "new question")).resolves.toBeUndefined();
  expect(action).toHaveBeenCalledTimes(1);
  state = render(action, [project()]);
  expect(state.pendingCreation("project", "parent")?.requestId).toBe(original);
});

it("restores pending identity after remount and consumes a background receipt without replay", async () => {
  const action = vi.fn(async () => ({
    confirmed: false,
    requestId: original,
  })) as unknown as Action;
  const owner = project();
  let state = render(action, [owner]);
  expect(state.pendingCreation("project", "parent")?.requestId).toBe(original);
  await expect(state.create("project", "parent")).resolves.toBeUndefined();
  expect(action).toHaveBeenCalledWith("side", {
    operation: "recover",
    method: "areal/side/create",
    projectId: "project",
    sourceThreadId: "parent",
    requestId: original,
  });
  const settled = {
    ...owner,
    pending: [],
    outcomes: {
      [original]: {
        accepted: true,
        status: "completed",
        method: operation.method,
        sourceThreadId: "parent",
        threadId: "child",
        operation: { ...operation, target: { kind: "thread", threadId: "child" } },
      },
    },
  };
  state = render(action, [settled]);
  expect(state.pendingCreation("project", "parent")).toBeUndefined();
  expect(state.tabs.map((tab) => tab.childId)).toEqual(["child"]);
  expect(action).toHaveBeenCalledTimes(1);
});

it("retains unknown when a snapshot omits the receipt or reports another source", () => {
  const action = vi.fn() as unknown as Action;
  render(action, [project()]);
  const missing = { id: "project", pending: [], outcomes: {} };
  expect(render(action, [missing]).pendingCreation("project", "parent")?.requestId).toBe(original);
  const wrong = {
    ...missing,
    outcomes: {
      [original]: {
        accepted: true,
        status: "completed",
        sourceThreadId: "other",
        threadId: "child",
        operation: { ...operation, target: { kind: "thread", threadId: "child" } },
      },
    },
  };
  expect(render(action, [wrong]).pendingCreation("project", "parent")?.requestId).toBe(original);
});

it("settles a confirmed failure locally without creating a tab or retrying", async () => {
  const action = vi.fn(async () => ({
    confirmed: true,
    requestId: original,
    status: "failed",
    accepted: false,
    message: "Source unavailable",
  })) as unknown as Action;
  let state = render(action, [project()]);
  await state.recoverCreation("project", "parent");
  state = render(action, [{ id: "project", pending: [], outcomes: {} }]);
  expect(state.pendingCreation("project", "parent")).toBeUndefined();
  expect(state.creationError("project", "parent")).toBe("Source unavailable");
  expect(state.tabs).toEqual([]);
  expect(action).toHaveBeenCalledTimes(1);
});

it.each(["archived", "stale", "offline", "reply"])(
  "locally releases a %s side tab and allows a fresh creation",
  async (reason) => {
    let count = 0;
    const action = vi.fn(async (_name, request) => {
      if (request.operation === "create") return { threadId: "child" + ++count };
      throw Object.assign(new Error("THREAD_ARCHIVED: history is readable"), {
        code: "COMMAND_FAILED",
      });
    }) as unknown as Action;
    const projects = [
      { id: "project", state: { threads: { child1: { desktop: { archived: false } } } } },
    ];
    const tab = await render(action, projects, "first").create("project", "parent");
    projects[0].state.threads.child1.desktop.archived = reason === "archived";
    const connection = reason === "stale" ? "second" : reason === "offline" ? undefined : "first";
    const current = render(action, projects, connection);
    await current.close(tab!);
    await current.close(tab!);
    expect(render(action, projects, connection).tabs).toEqual([]);
    expect(action).toHaveBeenCalledTimes(reason === "reply" ? 2 : 1);
    expect((await render(action, projects, "second").create("project", "parent"))?.childId).toBe(
      "child2",
    );
  },
);

it("keeps an unknown close until the original request reports archival", async () => {
  const action = vi.fn(async (_name, request) => {
    if (request.operation === "create") return { threadId: "child" };
    if (request.operation === "close") throw new Error("offline");
    return { confirmed: true, accepted: false, message: "THREAD_ARCHIVED" };
  }) as unknown as Action;
  const tab = await render(action, [], "first").create("project", "parent");
  await expect(render(action, [], "first").close(tab!)).rejects.toThrow("offline");
  const current = render(action, [], "first");
  expect(current.tabs[0]?.closeRequestId).toBeTruthy();
  await current.close(tab!);
  expect(vi.mocked(action).mock.calls[2]?.[1]).toMatchObject({
    operation: "recover",
    requestId: current.tabs[0].closeRequestId,
  });
  expect(render(action, [], "first").tabs).toEqual([]);
});

it("recovers an unconfirmed close on the live connection even after desktop.archived projects", async () => {
  let recoverCalls = 0;
  const action = vi.fn(async (_name, request) => {
    if (request.operation === "create") return { threadId: "child" };
    if (request.operation === "close")
      return { confirmed: true, accepted: true, cleanupConfirmed: false };
    recoverCalls++;
    return {
      confirmed: true,
      accepted: true,
      cleanupConfirmed: recoverCalls >= 2,
    };
  }) as unknown as Action;
  const projects = [
    { id: "project", state: { threads: { child: { desktop: { archived: false } } } } },
  ];
  const tab = await render(action, projects, "first").create("project", "parent");
  await expect(render(action, projects, "first").close(tab!)).rejects.toThrow(
    "chat.side.closeUnconfirmed",
  );
  // Core 在清理完成前就会先投影 desktop.archived = true；原连接仍在时必须继续按原 requestId 核对。
  projects[0].state.threads.child.desktop.archived = true;
  const pending = render(action, projects, "first");
  const closeRequestId = pending.tabs[0]?.closeRequestId;
  expect(closeRequestId).toBeTruthy();

  await expect(pending.close(tab!)).rejects.toThrow("chat.side.closeUnconfirmed");
  expect(vi.mocked(action).mock.calls[2]?.[1]).toMatchObject({
    operation: "recover",
    method: "areal/side/close",
    projectId: "project",
    threadId: "child",
    requestId: closeRequestId,
  });
  expect(render(action, projects, "first").tabs).toHaveLength(1);

  await render(action, projects, "first").close(tab!);
  expect(vi.mocked(action).mock.calls[3]?.[1]).toMatchObject({
    operation: "recover",
    method: "areal/side/close",
    projectId: "project",
    threadId: "child",
    requestId: closeRequestId,
  });
  expect(render(action, projects, "first").tabs).toEqual([]);
});

it("inserts an optimistic pending tab before side.create resolves and promotes it in place", async () => {
  let resolveCreate!: (value: Data) => void;
  const action = vi.fn(
    () =>
      new Promise<Data>((resolve) => {
        resolveCreate = resolve;
      }),
  ) as unknown as Action;
  const projects = [{ id: "project", pending: [], outcomes: {} }];
  const state = render(action, projects, "conn-1");
  const creating = state.create("project", "parent", "Explain this race");

  const pendingState = render(action, projects, "conn-1");
  expect(pendingState.tabs).toHaveLength(1);
  expect(pendingState.tabs[0]?.id).toMatch(/^side:pending:/);
  expect(pendingState.tabs[0]?.ordinal).toBe(1);
  expect(pendingState.tabs[0]?.creation).toMatchObject({
    status: "creating",
    initialText: "Explain this race",
  });

  resolveCreate({ threadId: "child-1", turnId: "turn-1" });
  const resolved = await creating;
  const liveState = render(action, projects, "conn-1");
  expect(resolved?.childId).toBe("child-1");
  expect(liveState.tabs).toHaveLength(1);
  expect(liveState.tabs[0]).toMatchObject({
    id: "side:child-1",
    childId: "child-1",
    ordinal: 1,
    creation: {
      status: "connecting",
      initialText: "Explain this race",
      turnId: "turn-1",
    },
  });
});

it("ignores stale side.create promotion when the pending tab was closed mid-flight", async () => {
  let resolveCreate!: (value: Data) => void;
  const action = vi.fn(
    () =>
      new Promise<Data>((resolve) => {
        resolveCreate = resolve;
      }),
  ) as unknown as Action;
  const projects = [{ id: "project", pending: [], outcomes: {} }];
  const creating = render(action, projects, "conn-1").create("project", "parent", "Cancel me");

  const pendingState = render(action, projects, "conn-1");
  expect(pendingState.tabs).toHaveLength(1);
  await pendingState.close(pendingState.tabs[0]!);
  expect(render(action, projects, "conn-1").tabs).toEqual([]);

  resolveCreate({ threadId: "child-stale" });
  const result = await creating;
  expect(result).toBeUndefined();
  expect(render(action, projects, "conn-1").tabs).toEqual([]);
  expect(action).toHaveBeenCalledTimes(1);
});

it("preserves user text on regular side.create failure and retries cleanly on the same slot", async () => {
  let attempt = 0;
  const action = vi.fn(async (_name, request) => {
    attempt++;
    if (attempt === 1) {
      throw Object.assign(new Error("Project busy"), { code: "RESOURCE_UNAVAILABLE" });
    }
    expect(request.operation).toBe("create");
    expect(request.firstInput).toEqual({ text: "Retry this question" });
    return { threadId: "child-retried" };
  }) as unknown as Action;
  const projects = [{ id: "project", pending: [], outcomes: {} }];

  await expect(
    render(action, projects, "conn-1").create("project", "parent", "Retry this question"),
  ).rejects.toThrow("Project busy");

  const failedState = render(action, projects, "conn-1");
  expect(failedState.tabs).toHaveLength(1);
  const failedTab = failedState.tabs[0]!;
  expect(failedTab.creation).toMatchObject({
    status: "failed",
    initialText: "Retry this question",
  });
  const firstRequestId = failedTab.creation?.requestId;
  expect(firstRequestId).toBeTruthy();

  const retried = await failedState.retryCreation(failedTab);
  expect(retried?.childId).toBe("child-retried");
  expect((vi.mocked(action).mock.calls[1]?.[1] as Data | undefined)?.requestId).not.toBe(
    firstRequestId,
  );
  const settled = render(action, projects, "conn-1");
  expect(settled.tabs).toHaveLength(1);
  expect(settled.tabs[0]?.childId).toBe("child-retried");
  expect(settled.tabs[0]?.ordinal).toBe(failedTab.ordinal);
});

it("keeps unconfirmed pending tab without auto-retry on submissionUnknown and promotes on recover", async () => {
  const action = vi.fn(async (_name, request) => {
    if (request.operation === "create") {
      throw Object.assign(new Error("timeout"), {
        submissionUnknown: true,
        requestId: original,
        outcome: { kind: "unconfirmed", operation },
      });
    }
    expect(request).toMatchObject({
      operation: "recover",
      method: "areal/side/create",
      requestId: original,
    });
    return { confirmed: true, requestId: original, threadId: "child-recovered" };
  }) as unknown as Action;
  const projects = [{ id: "project", pending: [], outcomes: {} }];

  await expect(
    render(action, projects, "conn-1").create("project", "parent", "Unknown prompt"),
  ).rejects.toThrow("timeout");

  const unknownState = render(action, projects, "conn-1");
  expect(unknownState.tabs).toHaveLength(1);
  expect(unknownState.tabs[0]?.creation).toMatchObject({
    status: "awaitingRecovery",
    requestId: original,
    initialText: "Unknown prompt",
  });

  // 再次调用 retryCreation 决不能重发新的 create，只能核对原请求。
  const recovered = await unknownState.recoverCreation("project", "parent");
  expect(recovered?.childId).toBe("child-recovered");
  expect(action).toHaveBeenCalledTimes(2);
  const settled = render(action, projects, "conn-1");
  expect(settled.tabs).toHaveLength(1);
  expect(settled.tabs[0]).toMatchObject({
    id: "side:child-recovered",
    childId: "child-recovered",
    creation: {
      status: "connecting",
      requestId: original,
      initialText: "Unknown prompt",
    },
  });
});
