import "@areal/harness-ui/surfaces.css";
import type {} from "@vitest/browser-playwright";
import { HostClient } from "@areal/client";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { GeneralSettings } from "../settings/DisplaySettings.js";
import { FollowUpContext } from "../settings/applicationPreferences.js";
import { Composer } from "../Composer.js";
import { releaseSettledStops } from "../conversationStop.js";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import type { Action, Data } from "../services.js";

function mount() {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const projectId = crypto.randomUUID();
  const action = vi.fn(async (_name: string, _params: Data) => ({}));
  const readAction = vi.fn(async () => ({ data: [] })) as unknown as Action;
  const render = (
    turnId: string,
    status = "inProgress",
    cards: Data[] = [],
    staleHistory = false,
    options: {
      queue?: Data;
      id?: string;
      configured?: boolean;
      revision?: number;
      followUp?: string;
      pending?: Data[];
    } = {},
  ) => {
    const id = options.id ?? "thread";
    const model = { providerId: "test", modelId: "areal_3d_self_improve_v2_preview" };
    const config = {
      model,
      revision: options.revision ?? 1,
      parameters: { reasoningEffort: "high" },
      options: { permissionPreset: "autoReview" },
      permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
    };
    const thread = { id, staleHistory, turns: [{ id: turnId, status, items: [] }] };
    const project = {
      id: projectId,
      models: options.configured
        ? [{ ...model, available: true, reasoningEffortOptions: ["low", "high"] }]
        : [],
      pending: options.pending ?? [],
      configurations: options.configured ? { [id]: config } : {},
      core: { features: { ordinaryTurnSubmit: true, permissionPresets: true } },
      state: {
        connected: !staleHistory,
        queues: { [id]: options.queue },
        threads: { [id]: thread },
        interactions: { thread: { data: cards } },
      },
    };
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <FollowUpContext.Provider value={options.followUp}>
            <Composer
              key={id}
              project={project}
              thread={thread}
              action={action as unknown as Action}
              readAction={readAction}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
            />
          </FollowUpContext.Provider>
        </ApplicationIntlProvider>,
      ),
    );
  };
  onTestFinished(() => {
    root.unmount();
    host.remove();
    releaseSettledStops(projectId, { id: "thread", turns: [] });
  });
  const input = () => host.querySelector<HTMLElement>(".lexical-chat-input")!;
  const stop = () => host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!;
  const send = () => host.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!;
  return { host, action, render, input, stop, send };
}

function key(target: HTMLElement, values: KeyboardEventInit, type = "keydown") {
  target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...values }));
}

function card(turnId: string, kind: string) {
  return {
    requestId: kind + turnId,
    threadId: "thread",
    turnId,
    kind,
    status: "pending",
    tool: "write_file",
    reason: "approval-" + turnId,
    questions: [{ id: "q", title: "question-" + turnId }],
  };
}

function trackClicks(host: HTMLElement) {
  const hits: string[] = [];
  host.addEventListener(
    "click",
    (event) => {
      const button = (event.target as Element).closest("button")!;
      hits.push(button.dataset.testid ?? button.dataset.actionMode!);
    },
    true,
  );
  return hits;
}

test("a double click hitting Stop then Continue only pauses", async () => {
  const { host, action, render, stop } = mount();
  render("A");
  const hits = trackClicks(host);
  action.mockImplementationOnce(async () => {
    render("A", "interrupted");
    return {};
  });
  await userEvent.dblClick(stop());
  expect(hits).toEqual(["stop", "chat-continue-button"]);
  expect(action.mock.calls.map(([name]) => name)).toEqual(["stop"]);
  const resume = host.querySelector<HTMLButtonElement>('[data-testid="chat-continue-button"]')!;
  resume.focus();
  await userEvent.keyboard("{Enter}");
  expect(action).toHaveBeenLastCalledWith(
    "continue",
    expect.objectContaining({ expectedTurnId: "A" }),
  );
});

test("a double click hitting Continue then Stop leaves the resumed turn running", async () => {
  const { host, action, render, stop } = mount();
  render("A", "interrupted");
  const hits = trackClicks(host);
  action.mockImplementationOnce(async () => {
    render("B");
    return {};
  });
  await userEvent.dblClick(
    host.querySelector<HTMLButtonElement>('[data-testid="chat-continue-button"]')!,
  );
  expect(hits).toEqual(["chat-continue-button", "stop"]);
  expect(action.mock.calls.map(([name]) => name)).toEqual(["continue"]);
  expect(action).toHaveBeenCalledWith("continue", expect.objectContaining({ expectedTurnId: "A" }));
  stop().focus();
  await userEvent.keyboard("{Enter}");
  expect(action).toHaveBeenLastCalledWith("stop", expect.objectContaining({ turnId: "B" }));
});

test("a stop rejected before Host dispatch restores Stop and allows sending the live draft", async () => {
  const { action, render, input, stop, send } = mount();
  const client = new HostClient({
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw Error("unexpected bootstrap");
    },
  });
  onTestFinished(() => client.close());
  action.mockImplementationOnce((_, params) =>
    client.command(
      "turn.stop",
      params.projectId,
      { threadId: params.threadId, expectedTurnId: params.turnId },
      params.requestId,
    ),
  );
  render("A");
  await userEvent.click(stop());
  await vi.waitFor(() => expect(action.mock.settledResults[0].type).toBe("rejected"));
  expect.soft(stop().disabled).toBe(false);
  await userEvent.click(input());
  await userEvent.keyboard("follow-up");
  await vi.waitFor(() => expect(send()).toBeTruthy());
  expect(send().disabled).toBe(false);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action).toHaveBeenLastCalledWith("send", expect.objectContaining({ text: "follow-up" }));
});

test("holding Escape over a turn change cannot cancel the next turn in the editor", () => {
  const { input, render, action } = mount();
  render("A");
  key(input(), { key: "Escape" });
  render("B");
  key(input(), { key: "Escape", repeat: true });
  expect(action).toHaveBeenCalledTimes(1);
  key(input(), { key: "Escape" });
  expect(action).toHaveBeenLastCalledWith("stop", expect.objectContaining({ turnId: "B" }));
});

test.each([false, true])(
  "stopping preserves editable follow-up until terminal projection (ctrl=%s)",
  async (ctrlKey) => {
    const { action, render, input, stop, send } = mount();
    render("A");
    let accept!: () => void;
    action.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = () => resolve({});
        }),
    );
    await userEvent.click(stop());
    expect(stop().getAttribute("aria-busy")).toBe("true");
    await userEvent.click(input());
    await userEvent.keyboard("next");
    await vi.waitFor(() => expect(send()).toBeTruthy());
    expect.soft(send().disabled).toBe(true);
    key(input(), { key: "Enter", ctrlKey });
    accept();
    await vi.waitFor(() => expect(action.mock.settledResults[0].type).toBe("fulfilled"));
    expect(action).toHaveBeenCalledTimes(1);
    expect(input().textContent).toBe("next");
    expect(send().disabled).toBe(true);
    render("A", "interrupted");
    await vi.waitFor(() => expect(send().disabled).toBe(false));
    await userEvent.click(send());
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action).toHaveBeenLastCalledWith(
      "send",
      expect.objectContaining({ text: "next", enqueue: false }),
    );
  },
);

test.each(["approval", "question"])(
  "isolates a pending %s across interruption and a new turn",
  (kind) => {
    const { host, render } = mount();
    const old = card("A", kind);
    render("A", "inProgress", [old]);
    expect(host.textContent).toContain(kind + "-A");
    render("A", "interrupted", [old]);
    expect.soft(host.textContent).not.toContain(kind + "-A");
    render("B", "inProgress", [old, { ...old, threadId: "other", turnId: "B" }, card("B", kind)]);
    expect(host.textContent).not.toContain(kind + "-A");
    expect(host.textContent).toContain(kind + "-B");
  },
);

test("a transient same-generation reconnect keeps an unanswered question draft", async () => {
  const { host, render, action } = mount();
  const question = card("A", "question");
  render("A", "inProgress", [question]);
  const input = host.querySelector("textarea")!;
  await userEvent.click(input);
  await userEvent.keyboard("my draft");
  render("A", "inProgress", [question], true);
  expect.soft(host.querySelector("textarea")).toBe(input);
  render("A", "inProgress", [question]);
  expect(host.querySelector("textarea")!.value).toBe("my draft");
  expect(action).not.toHaveBeenCalled();
  render("A", "inProgress", [], true);
  expect(host.querySelector(".decision-card")).toBeNull();
});

test.each(["approval", "question"])(
  "a retained %s keeps its unknown state through reconnect",
  async (kind) => {
    const { host, render, action } = mount();
    const request = card("A", kind);
    render("A", "inProgress", [request]);
    action.mockRejectedValueOnce(
      Object.assign(Error("response lost"), { submissionUnknown: true }),
    );
    const decision = host.querySelector<HTMLElement>(".decision-card")!;
    if (kind === "question") {
      await userEvent.click(host.querySelector("textarea")!);
      await userEvent.keyboard("answer{Enter}");
    } else {
      key(decision.querySelector("button")!, { key: "Escape" });
    }
    const lookup = kind === "question" ? "核对待回答状态" : "核对待审批状态";
    await vi.waitFor(() => expect(host.textContent).toContain(lookup));
    render("A", "inProgress", [request], true);
    expect.soft(host.querySelector(".decision-card")).toBe(decision);
    render("A", "inProgress", [request]);
    expect(host.textContent).toContain(lookup);
    if (kind === "question") {
      expect(host.querySelector("textarea")!.value).toBe("answer");
      expect(host.querySelector("textarea")!.disabled).toBe(true);
    }
    expect(action).toHaveBeenCalledOnce();
    render("A", "inProgress", [], true);
    expect(host.querySelector(".decision-card")).toBeNull();
  },
);

test.each([
  ["composer", "229"],
  ["composer", "end"],
  ["composer", "meta"],
  ["question", "end"],
])("IME confirmation Enter in %s (%s) never submits", async (surface, sequence) => {
  const { host, render, action, input, send } = mount();
  const question = surface === "question";
  render("A", "inProgress", question ? [card("A", "question")] : []);
  const target = question ? host.querySelector("textarea")! : input();
  await userEvent.click(target);
  await userEvent.keyboard("ok");
  if (!question) await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  const enter = { key: "Enter", code: "Enter" };
  key(target, { key: "Process", code: "Enter" });
  key(target, { key: "Dead", code: "Enter" });
  if (sequence === "229") key(target, { ...enter, keyCode: 229, ctrlKey: true });
  else {
    const end = new CompositionEvent("compositionend", { bubbles: true, data: "好" });
    const confirm = new KeyboardEvent("keydown", {
      ...enter,
      metaKey: sequence === "meta",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(confirm, "timeStamp", { value: end.timeStamp + 1 });
    target.dispatchEvent(end);
    target.dispatchEvent(confirm);
  }
  key(target, enter, "keyup");
  await userEvent.keyboard("{ArrowRight}");
  if (!question) expect.soft(input().textContent).toBe("ok");
  expect(action).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  if (question)
    expect(action).toHaveBeenCalledWith(
      "respond",
      expect.objectContaining({ answers: { q: "ok" } }),
    );
  else expect(action).toHaveBeenCalledWith("send", expect.objectContaining({ text: "ok" }));
});

test("Escape followed by a submit in the same event turn keeps the live draft", async () => {
  const { render, input, send, action } = mount();
  render("A");
  await userEvent.click(input());
  await userEvent.keyboard("pending");
  await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  key(input(), { key: "Escape" });
  key(input(), { key: "Enter" });
  await userEvent.keyboard("{ArrowRight}");
  expect(action.mock.calls.map(([name]) => name)).toEqual(["stop"]);
  expect(input().textContent).toBe("pending");
});

test.each(["approval", "question"])("a held Escape cannot act on a new %s card", async (kind) => {
  const { render, host, action } = mount();
  render("B", "inProgress", [card("B", kind)]);
  const decision = host.querySelector<HTMLElement>(".decision-card button")!;
  expect(decision).toBeTruthy();
  key(decision, { key: "Escape", repeat: true });
  await userEvent.keyboard("{ArrowRight}");
  expect(action).not.toHaveBeenCalled();
  expect(host.querySelector("form[hidden]")).toBeNull();
});

function deferredReceipt() {
  let resolve!: (value: object) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<object>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { resolve, reject, promise };
}

test("rapid sends keep focus, a stable dock and one action while receipts serialize", async () => {
  const { host, action, render, input, send, stop } = mount();
  render("A");
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(input());
  const dock = host.querySelector<HTMLElement>(".composer-dock")!;
  const height = dock.offsetHeight;
  for (const text of ["1", "2", "3"]) {
    await userEvent.keyboard(text);
    await vi.waitFor(() => expect(send()?.disabled).toBe(false));
    expect(stop()).toBeNull();
    if (text === "2") await userEvent.click(send());
    else await userEvent.keyboard("{Enter}");
    expect(input().textContent).toBe("");
    expect(input().isContentEditable).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(host.textContent).not.toContain("发送中");
    expect(dock.offsetHeight - height).toBe(0);
    expect(stop()).toBeTruthy();
  }
  expect(action).toHaveBeenCalledOnce();
  expect(
    [...host.querySelectorAll(".composer-queue-copy")].map((node) => node.textContent),
  ).toEqual(["1", "2", "3"]);
  gate.resolve({ queued: true });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
  expect(action.mock.calls.map(([, p]) => p.text)).toEqual(["1", "2", "3"]);
});

test("a failed send and retry never replace a newer draft", async () => {
  const { host, action, render, input } = mount();
  render("A", "completed");
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2");
  expect(input().textContent).toBe("2");
  gate.reject(new Error("offline"));
  const retry = () => host.querySelector<HTMLButtonElement>('[aria-label="重试 1"]')!;
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  expect(input().textContent).toBe("2");
  await userEvent.click(retry());
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls.map(([, p]) => p.text)).toEqual(["1", "1"]);
  expect(input().textContent).toBe("2");
});

function pendingQueue(count = 3) {
  return {
    revision: 8,
    paused: true,
    items: Array.from({ length: count }, (_, index) => ({
      id: String(index + 1),
      status: "pending",
      input: [{ type: "text", text: index ? "message".repeat(30) + index : "2" }],
    })),
  };
}

test.each(["inProgress", "completed"])(
  "send now while %s targets the selected item in one atomic operation",
  async (status) => {
    const { host, render, action } = mount();
    render("A", status, [], false, { queue: pendingQueue() });
    expect(host.textContent).not.toMatch(/队列已暂停|继续队列/);
    const running = status === "inProgress";
    action.mockResolvedValueOnce({
      queueRevision: 9,
      queueItemId: "3",
      turnId: running ? "A" : "new",
      itemId: "sent",
    });
    await userEvent.click(host.querySelectorAll<HTMLButtonElement>('[aria-label^="立即发送 "]')[2]);
    expect(action).toHaveBeenCalledExactlyOnceWith(
      "queueEdit",
      expect.objectContaining({
        expectedRevision: 8,
        operation: "steer",
        queueItemId: "3",
        expectedTurnId: running ? "A" : "idle",
      }),
    );
  },
);

test("Escape belongs to composition, then the open catalog, then the active turn", async () => {
  const { host, render, input, action } = mount();
  render("A");
  await userEvent.click(input());
  key(input(), { key: "Escape", isComposing: true });
  expect(action).not.toHaveBeenCalled();
  await userEvent.keyboard("/");
  await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeTruthy());
  await userEvent.keyboard("{Escape}");
  expect(action).not.toHaveBeenCalled();
  await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!);
  await userEvent.keyboard("{Escape}");
  expect(action).not.toHaveBeenCalled();
  await userEvent.click(input());
  await userEvent.keyboard("{Escape}");
  expect(action).toHaveBeenCalledExactlyOnceWith("stop", expect.objectContaining({ turnId: "A" }));
});

test.each([380, 440])("long model, queue and six controls fit a %ipx pane", async (width) => {
  const { host, render, input } = mount();
  host.style.width = width + "px";
  host.style.marginTop = "220px";
  render("A", "completed", [], false, { queue: pendingQueue(6), configured: true });
  const toolbar = host.querySelector<HTMLElement>(".composer-toolbar")!;
  const buttons = Array.from(toolbar.querySelectorAll("button"));
  expect(buttons).toHaveLength(6);
  expect(buttons[2].dataset.testid).toBe("composer-model-trigger");
  expect(buttons[4].dataset.testid).toBe("context-meter");
  expect(buttons[5].dataset.testid).toBe("chat-send-button");
  await userEvent.click(input());
  const boxes = buttons.map((button) => button.getBoundingClientRect());
  for (const [index, box] of boxes.entries()) {
    expect(box.width).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThanOrEqual(
      index ? boxes[index - 1].right : toolbar.getBoundingClientRect().left,
    );
    expect(box.right).toBeLessThanOrEqual(toolbar.getBoundingClientRect().right + 0.5);
    expect(Math.abs(box.top + box.height / 2 - boxes[0].top - boxes[0].height / 2)).toBeLessThan(1);
  }
  const text = buttons[2].querySelector<HTMLElement>(".truncate")!;
  expect(text.clientWidth).toBeGreaterThan(0);
  expect(text.clientWidth).toBeLessThan(text.scrollWidth);
  expect(getComputedStyle(text).textOverflow).toBe("ellipsis");
  const rows = host.querySelector<HTMLElement>(".composer-queue-rows")!;
  expect(rows.scrollHeight).toBeGreaterThan(rows.offsetHeight);
  const index = rows.querySelector(".composer-queue-index")!;
  expect(index.getBoundingClientRect().right).toBeLessThan(
    rows.querySelector(".composer-queue-copy")!.getBoundingClientRect().left,
  );
  const gapX = (boxes[1].right + boxes[2].left) / 2;
  const bounds = toolbar.getBoundingClientRect();
  expect(
    document.elementFromPoint(gapX, boxes[1].top + boxes[1].height / 2)?.closest("button"),
  ).toBeNull();
  await userEvent.click(toolbar, {
    position: { x: gapX - bounds.left, y: boxes[1].top + boxes[1].height / 2 - bounds.top },
  });
  expect(document.activeElement).toBe(input());
});

test("switching threads isolates the active send, failed row and next draft without shelf animation", async () => {
  const { host, render, action, input } = mount();
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  render("A");
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2");
  render("B", "inProgress", [], false, { id: "other" });
  await userEvent.click(input());
  await userEvent.keyboard("other");
  gate.reject(Error("offline"));
  await vi.waitFor(() => expect(action.mock.settledResults[0]?.type).toBe("rejected"));
  expect(input().textContent).toBe("other");
  expect(host.querySelector(".composer-queue")).toBeNull();
  render("A");
  await vi.waitFor(() => expect(input().textContent).toBe("2"));
  const shelf = host.querySelector<HTMLElement>(".composer-queue")!;
  expect(shelf.querySelector(".composer-queue-copy")?.textContent).toBe("1");
  expect(getComputedStyle(shelf).animationName).toBe("none");
  expect(shelf.getAnimations()).toHaveLength(0);
  const top = shelf.getBoundingClientRect().top;
  await userEvent.click(input());
  expect(shelf.getBoundingClientRect().top).toBe(top);
});

test("queue waits for configuration and carries the preferred steer intent across early receipts", async () => {
  const { render, action, input } = mount();
  const options = { configured: true, followUp: "steer" };
  render("A", "completed", [], false, {
    ...options,
    pending: [
      {
        method: "areal/thread/configure",
        awaitingResponse: true,
        params: { threadId: "thread", requestId: "setting" },
      },
    ],
  });
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2{Enter}3{Meta>}{Enter}{/Meta}");
  expect(action).not.toHaveBeenCalled();
  expect(input().textContent).toBe("");
  action.mockResolvedValueOnce({ turnId: "live" });
  render("A", "completed", [], false, { ...options, revision: 2 });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
  expect(action.mock.calls.map(([name, p]) => [name, p.text, p.expectedTurnId])).toEqual([
    ["send", "1", undefined],
    ["steer", "2", "live"],
    ["send", "3", "live"],
  ]);
});

test("general settings writes the same library preference consumed by the scoped workspace", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const action = vi.fn(async () => ({}));
  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <GeneralSettings
          connected
          action={action as unknown as Action}
          settings={{ busyEnter: "steer" }}
        />
      </ApplicationIntlProvider>,
    ),
  );
  const button = (text: string) =>
    Array.from(host.querySelectorAll("button")).find((node) => node.textContent === text)!;
  expect(button("调整方向").getAttribute("aria-selected")).toBe("true");
  await userEvent.click(button("加入队列"));
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith("library", {
      operation: "settings",
      key: "busyEnter",
      value: "queue",
    }),
  );
});
