import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { Action, Data } from "./services.js";
import { useWorkspacePanels } from "./state/useWorkspacePanels.js";
import { useSideChatTabs } from "./useSideChatTabs.js";

// 无 DOM 的 hook 调度器让回执推送与请求响应可以按指定顺序交错。
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as (() => void)[],
}));
vi.mock("react", () => ({
  useMemo: (factory: () => unknown) => factory(),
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
vi.mock("./terminal/terminalWorkspace.js", () => ({ isTerminalTab: () => false }));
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
  const panels = useWorkspacePanels();
  const side = useSideChatTabs(
    action,
    projects,
    connection,
    panels.replaceSideTab,
    panels.surfaceSideTab,
  );
  panels.commitOwner("project:parent", []);
  return { ...side, panels };
}
function render(action: Action, projects: Data[], connection?: string) {
  let result: ReturnType<typeof RenderSideChatTabs>;
  for (let turn = 0; turn < 10; turn++) {
    hooks.cursor = 0;
    hooks.dirty = false;
    result = RenderSideChatTabs(action, projects, connection);
    for (const effect of hooks.effects.splice(0)) effect();
    if (!hooks.dirty) return result;
  }
  throw new Error("Hook did not settle");
}
function create(view: ReturnType<typeof render>) {
  const submission = view.begin("project", "parent", "");
  if (!submission.accepted) throw new Error("not admitted");
  return submission.completion;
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
  await expect(create(state)).rejects.toThrow("unknown");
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

  expect(state.begin("project", "parent", "new question").accepted).toBe(false);
  expect(action).not.toHaveBeenCalled();
  await expect(state.recoverCreation("project", "parent")).resolves.toBeUndefined();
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
  await expect(state.recoverCreation("project", "parent")).resolves.toBeUndefined();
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
  expect(state.panels.view.panelTabs).toEqual(["side:child"]);
  expect(state.panels.view.panel).toBe("");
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
    const tab = await create(render(action, projects, "first"));
    projects[0].state.threads.child1.desktop.archived = reason === "archived";
    const connection = reason === "stale" ? "second" : reason === "offline" ? undefined : "first";
    const current = render(action, projects, connection);
    await current.close(tab!);
    await current.close(tab!);
    expect(render(action, projects, connection).tabs).toEqual([]);
    expect(action).toHaveBeenCalledTimes(reason === "reply" ? 2 : 1);
    expect((await create(render(action, projects, "second")))?.childId).toBe("child2");
  },
);

it("keeps an unknown close until the original request reports archival", async () => {
  const action = vi.fn(async (_name, request) => {
    if (request.operation === "create") return { threadId: "child" };
    if (request.operation === "close") throw new Error("offline");
    return { confirmed: true, accepted: false, message: "THREAD_ARCHIVED" };
  }) as unknown as Action;
  const tab = await create(render(action, [], "first"));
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
  const tab = await create(render(action, projects, "first"));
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

it.each(["direct", "snapshot", "recover", "replaced"])(
  "honors close intent on %s confirmation without reopening",
  async (route) => {
    let deliver!: (value: Data) => void;
    const direct = new Promise<Data>((resolve) => {
      deliver = resolve;
    });
    const action = vi.fn(async (_name: string, request: Data) => {
      if (request.operation === "create") return direct;
      if (request.operation === "recover")
        return { confirmed: true, requestId: request.requestId, threadId: "accepted" };
      return { cleanupConfirmed: true };
    }) as unknown as Action;
    const projects = [{ id: "project", pending: [], outcomes: {} }];
    let view = render(action, projects, "one");
    const submit = view.begin("project", "parent", "first");
    if (!submit.accepted) throw new Error("not admitted");
    const requestId = submit.tab.requestId;
    expect(view.begin("project", "parent", "second")).toMatchObject({
      accepted: false,
      tab: { prompt: "first", requestId },
    });
    await view.close(submit.tab);
    view.forget(submit.tab);
    view = render(action, projects, route === "replaced" ? "two" : "one");
    expect(view.tabs).toHaveLength(0);
    expect(view.pendingCreation("project", "parent")).toBeUndefined();
    if (route === "recover") await view.recoverCreation("project", "parent");
    if (route === "snapshot") {
      view = render(
        action,
        [
          {
            id: "project",
            pending: [],
            outcomes: {
              [requestId]: {
                accepted: true,
                status: "completed",
                sourceThreadId: "parent",
                threadId: "accepted",
                operation: {
                  ...operation,
                  requestId,
                  target: { kind: "thread", threadId: "accepted" },
                },
              },
            },
          },
        ],
        "one",
      );
      expect(view.tabs).toHaveLength(0);
    }
    deliver({ threadId: "accepted" });
    await submit.completion;
    render(action, projects, route === "replaced" ? "two" : "one");
    const closes = vi
      .mocked(action)
      .mock.calls.filter(([, params]) => "operation" in params && params.operation === "close");
    expect(closes).toHaveLength(route === "replaced" ? 0 : 1);
    if (route !== "replaced")
      expect(closes[0][1]).toMatchObject({ threadId: "accepted", projectId: "project" });
    expect(render(action, projects, "one").tabs).toEqual([]);
  },
);

it("retains a hidden close request until its own cleanup is confirmed", async () => {
  const action = vi.fn(async (_name: string, request: Data) => {
    if (request.operation === "create") return { threadId: "child" };
    if (request.operation === "close") throw new Error("offline");
    return { confirmed: true, cleanupConfirmed: true };
  }) as unknown as Action;
  const view = render(action, [], "one");
  const submission = view.begin("project", "parent", "close me");
  if (!submission.accepted) throw new Error("not admitted");
  await view.close(submission.tab);
  view.forget(submission.tab);
  await submission.completion;
  render(action, [], "one");
  await vi.waitFor(() => expect(view.cleanup("project", "parent")).toBeDefined());
  const slot = view.cleanup("project", "parent")!;
  expect(slot.closeRequestId).toBeTruthy();
  await view.inspectCleanup(slot);
  expect(vi.mocked(action).mock.calls[2][1]).toMatchObject({
    method: "areal/side/close",
    requestId: slot.closeRequestId,
    threadId: "child",
  });
  expect(view.cleanup("project", "parent")).toBeUndefined();
  expect(render(action, [], "one").tabs).toEqual([]);
});

function receipt(requestId: string, sourceThreadId: string, threadId: string) {
  return {
    accepted: true,
    status: "completed",
    sourceThreadId,
    threadId,
    operation: { ...operation, requestId, target: { kind: "thread", threadId } },
  };
}

it.each(["", "new question", "dismissed"])(
  "projects a conflict receipt onto the owning tab strip (%s)",
  async (prompt) => {
    const action = vi.fn(async () => ({ requestId: original })) as unknown as Action;
    const projects = [{ id: "project", pending: [], outcomes: {} }];
    let view = render(action, projects);
    const attempt = view.begin("project", "parent", prompt);
    if (!attempt.accepted) throw new Error("not admitted");
    view.panels.revealSide(attempt.tab, false);
    await attempt.completion;
    view = render(action, projects);
    if (prompt === "dismissed") {
      await view.close(attempt.tab);
      view.panels.removeSide(attempt.tab);
      expect(view.pendingCreation("project", "parent")?.requestId).toBe(original);
    }
    const settled = [
      { ...projects[0], outcomes: { [original]: receipt(original, "parent", "older") } },
    ];
    view = render(action, settled);
    const retain = prompt === "new question";
    const expected = retain ? [attempt.tab.id, "side:older"] : ["side:older"];
    expect(view.tabs.map((tab) => tab.id)).toEqual(expected);
    expect(view.panels.view.panelTabs).toEqual(expected);
    expect(view.panels.view.panel).toBe(
      retain ? attempt.tab.id : prompt ? "launcher" : "side:older",
    );
    expect(render(action, [...settled]).panels.view.panelTabs).toEqual(expected);
    expect(action).toHaveBeenCalledTimes(1);
  },
);

it("only offers inspection after an in-flight hidden request becomes unknown", async () => {
  let deliver!: (value: Data) => void;
  const action = vi.fn(
    () =>
      new Promise<Data>((resolve) => {
        deliver = resolve;
      }),
  ) as unknown as Action;
  const view = render(action, []);
  const attempt = view.begin("project", "parent", "first");
  if (!attempt.accepted) throw new Error("not admitted");
  await view.close(attempt.tab);
  expect(view.pendingCreation("project", "parent")).toBeUndefined();
  deliver({});
  await attempt.completion;
  expect(view.pendingCreation("project", "parent")?.requestId).toBe(attempt.tab.requestId);
  expect(view.begin("project", "parent", "second").accepted).toBe(false);
});

it("serializes late child cleanup from a single multi-owner snapshot without replay", async () => {
  const closes: string[] = [];
  let finish!: () => void;
  const action = vi.fn(async (_name: string, request: Data) => {
    if (request.operation === "create") return {};
    closes.push(request.threadId);
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { cleanupConfirmed: true };
  }) as unknown as Action;
  const outcomes: Data = {};
  const view = render(action, []);
  for (const parent of ["one", "two"]) {
    const attempt = view.begin("project", parent, "first");
    if (!attempt.accepted) throw new Error("not admitted");
    await view.close(attempt.tab);
    await attempt.completion;
    const id = attempt.tab.requestId;
    outcomes[id] = receipt(id, parent, "child-" + parent);
  }
  const settled = [{ id: "project", pending: [], outcomes }];
  render(action, settled);
  render(action, [...settled]);
  expect(closes).toEqual(["child-one"]);
  finish();
  await vi.waitFor(() => {
    expect(render(action, settled).tabs).toEqual([]);
    expect(closes).toEqual(["child-one", "child-two"]);
  });
  finish();
  await vi.mocked(action).mock.results.at(-1)?.value;
  expect(render(action, [...settled]).tabs).toEqual([]);
  expect(action).toHaveBeenCalledTimes(4);
});
