import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { ComposerQueue, visibleOutboxRows } from "./ComposerQueue.js";
import type { OutgoingDraft } from "./composer/outbox.js";
import type { Action } from "./services.js";

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0 }));
const recovery = vi.hoisted(() => ({ giveUp: undefined as (() => void) | undefined }));
vi.mock("./errors/autoReconcile.js", () => ({
  useAutoReconcile: (_id: unknown, _enabled: unknown, _run: unknown, giveUp: () => void) => {
    recovery.giveUp = giveUp;
  },
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  // 组件在这里被当作函数直接调用，没有渲染器；自动核对的副作用不在本测试范围内。
  useRef: (current: unknown) => ({ current }),
  useEffect: () => {},
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots))
      hooks.slots[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.slots[index], (value: unknown) => (hooks.slots[index] = value)];
  },
}));
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.hoisted(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});

function grips(node: ReactNode): ComponentProps<"button">[] {
  if (Array.isArray(node)) return node.flatMap(grips);
  if (!isValidElement<ComponentProps<"button">>(node)) return [];
  return typeof node.props["aria-label"] === "string" &&
    node.props["aria-label"].startsWith("调整顺序 ")
    ? [node.props]
    : grips(node.props.children);
}
function queue(revision: number, ids: string[]) {
  return {
    revision,
    paused: false,
    items: ids.map((id) => ({ id, status: "pending", input: [{ type: "text", text: id }] })),
  };
}

beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
});

it("waits for a confirmed queue revision before applying another order to its projection", async () => {
  const project = {
    id: crypto.randomUUID(),
    state: {
      connected: true,
      queues: { thread: queue(1, ["1", "2", "3"]), other: queue(0, ["a", "b"]) },
    },
  };
  const action = vi.fn<Action>().mockResolvedValue(queue(2, ["1", "3", "2"]));
  const render = (threadId = "thread") => {
    hooks.cursor = 0;
    return grips(
      ComposerQueue({
        project,
        thread: { id: threadId, turns: [] },
        disabled: false,
        action: action as Action,
        onEdit: vi.fn(),
      }),
    );
  };
  const press = (id: string, key: string) => {
    const handle = render().find((button) => button["aria-label"] === `调整顺序 ${id}`)!;
    handle.onKeyDown!({ key, preventDefault() {} } as Parameters<
      NonNullable<typeof handle.onKeyDown>
    >[0]);
  };
  press("3", "ArrowUp");
  await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
  expect(action.mock.calls[0][1]).toMatchObject({
    expectedRevision: 1,
    queueItemIds: ["1", "3", "2"],
  });
  expect(render().every((button) => button.disabled)).toBe(true);
  expect(render("other").some((button) => button.disabled)).toBe(false);
  press("1", "ArrowDown");
  expect(action).toHaveBeenCalledOnce();

  project.state.queues.thread = queue(2, ["1", "3", "2"]);
  expect(render().some((button) => button.disabled)).toBe(false);
  press("3", "ArrowDown");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1][1]).toMatchObject({
    expectedRevision: 2,
    queueItemIds: ["1", "2", "3"],
  });
});

it("keeps the original queue request locked after automatic checks give up", () => {
  const projectId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const key = `areal-gui:draft:${projectId}:thread:queue-operation`;
  localStorage.setItem(key, JSON.stringify({ requestId, operation: "reorder" }));
  const project = {
    id: projectId,
    state: { connected: true, queues: { thread: queue(1, ["1", "2"]) } },
  };
  const action = vi.fn<Action>();
  const render = () => {
    hooks.cursor = 0;
    return grips(
      ComposerQueue({
        project,
        thread: { id: "thread", turns: [] },
        disabled: false,
        action: action as Action,
        onEdit: vi.fn(),
      }),
    );
  };
  expect(render().every((button) => button.disabled)).toBe(true);
  recovery.giveUp?.();
  expect(render().every((button) => button.disabled)).toBe(true);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    requestId,
    operation: "reorder",
  });
  expect(action).not.toHaveBeenCalled();
  localStorage.removeItem(key);
});

it("wraps the reorder grip button inside .composer-queue-grip so index numbers do not bleed past the handle", () => {
  const project = {
    id: crypto.randomUUID(),
    state: {
      connected: true,
      queues: { thread: queue(1, ["first", "second"]) },
    },
  };
  hooks.cursor = 0;
  const tree = ComposerQueue({
    project,
    thread: { id: "thread", turns: [] },
    disabled: false,
    action: vi.fn<Action>() as Action,
    onEdit: vi.fn(),
  });
  const findByClass = (node: ReactNode, className: string): ReactNode[] => {
    if (Array.isArray(node)) return node.flatMap((child) => findByClass(child, className));
    if (!isValidElement<{ className?: string; children?: ReactNode }>(node)) return [];
    const own = node.props.className === className ? [node] : [];
    return [...own, ...findByClass(node.props.children, className)];
  };
  const gripWrappers = findByClass(tree, "composer-queue-grip");
  expect(gripWrappers).toHaveLength(2);
  expect(grips(gripWrappers)).toHaveLength(2);
});

const emptyContext = { comments: [], references: [], skills: [], plugins: [] };

function activeDraft(overrides: Partial<OutgoingDraft> = {}): OutgoingDraft {
  return {
    id: "draft-1",
    text: "QUEUE_SECOND",
    files: [],
    steer: false,
    status: "active",
    requestId: "req-1",
    previousQueueIds: ["q-1"],
    context: emptyContext,
    ...overrides,
  };
}

function serverItem(id: string, text: string) {
  return { id, status: "pending", input: [{ type: "text", text }] };
}

it("folds an active plain-text outbox row when a new server queue row arrives before the send receipt", () => {
  const server = [serverItem("q-1", "QUEUE_FIRST"), serverItem("q-2", "QUEUE_SECOND")];
  const draft = activeDraft({ text: "QUEUE_SECOND", previousQueueIds: ["q-1"] });

  expect(visibleOutboxRows([draft], server)).toEqual([]);

  const project = {
    id: crypto.randomUUID(),
    state: {
      connected: true,
      queues: { thread: { revision: 2, paused: false, items: server } },
    },
  };
  hooks.cursor = 0;
  const tree = ComposerQueue({
    project,
    thread: { id: "thread", turns: [] },
    disabled: false,
    outbox: [draft],
    action: vi.fn<Action>() as Action,
    onEdit: vi.fn(),
  });
  const rows = (node: ReactNode): Array<Record<string, unknown>> => {
    if (Array.isArray(node)) return node.flatMap(rows);
    if (!isValidElement<Record<string, unknown>>(node)) return [];
    const own =
      typeof node.props.className === "string" &&
      node.props.className.split(" ").includes("composer-queue-row")
        ? [node.props]
        : [];
    return [...own, ...rows(node.props.children as ReactNode)];
  };
  const rendered = rows(tree);
  expect(rendered).toHaveLength(2);
  expect(rendered.map((props) => props["data-queue-id"])).toEqual(["q-1", "q-2"]);
  expect(rendered.some((props) => props["data-delivery"] === "active")).toBe(false);
});

it("keeps an active outbox row visible when identical text already existed in previousQueueIds", () => {
  const server = [serverItem("q-1", "repeat me")];
  const second = activeDraft({ id: "draft-2", text: "repeat me", previousQueueIds: ["q-1"] });

  expect(visibleOutboxRows([second], server)).toEqual([second]);

  const withSecondServer = [...server, serverItem("q-2", "repeat me")];
  expect(visibleOutboxRows([second], withSecondServer)).toEqual([]);
});

it("claims each newly arrived server queue row at most once and respects queued row ownership", () => {
  const serverOne = [serverItem("q-1", "same")];
  const firstActive = activeDraft({ id: "d-1", text: "same", previousQueueIds: [] });
  const secondActive = activeDraft({
    id: "d-2",
    text: "same",
    requestId: "req-2",
    previousQueueIds: [],
  });
  expect(visibleOutboxRows([firstActive, secondActive], serverOne)).toEqual([secondActive]);

  const queuedOwner = activeDraft({
    id: "d-queued",
    text: "same",
    status: "queued",
    queueItemId: "q-1",
    previousQueueIds: [],
  });
  expect(visibleOutboxRows([queuedOwner, secondActive], serverOne)).toEqual([secondActive]);
});

it("never folds non-active, undispatched, deferred, or rich-context outbox rows", () => {
  const server = [serverItem("q-2", "QUEUE_SECOND")];
  const cases: OutgoingDraft[] = [
    activeDraft({ id: "w", status: "waiting", previousQueueIds: [] }),
    activeDraft({ id: "f", status: "failed", reason: "err", previousQueueIds: [] }),
    activeDraft({ id: "u", status: "unknown", previousQueueIds: [] }),
    activeDraft({ id: "no-req", requestId: undefined, previousQueueIds: [] }),
    activeDraft({ id: "no-snap", previousQueueIds: undefined }),
    activeDraft({
      id: "with-file",
      files: [{ kind: "pasted-text", text: "extra" }],
      previousQueueIds: [],
    }),
    activeDraft({
      id: "with-skill",
      context: {
        ...emptyContext,
        skills: [{ id: "s1", name: "S", revision: "1", source: "test", description: "" }],
      },
      previousQueueIds: [],
    }),
  ];
  expect(visibleOutboxRows(cases, server)).toEqual(cases);
});
