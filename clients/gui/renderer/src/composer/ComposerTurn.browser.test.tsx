import type {} from "@vitest/browser-playwright";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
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
  const render = (turnId: string, status = "inProgress", cards: Data[] = []) => {
    const thread = { id: "thread", turns: [{ id: turnId, status, items: [] }] };
    const project = {
      id: projectId,
      models: [],
      pending: [],
      configurations: {},
      core: { features: { ordinaryTurnSubmit: true } },
      state: {
        connected: true,
        queues: {},
        threads: { thread },
        interactions: { thread: { data: cards } },
      },
    };
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <Composer
            project={project}
            thread={thread}
            action={action as unknown as Action}
            readAction={readAction}
            onPanel={vi.fn()}
            onNew={vi.fn()}
            executionBlocked={false}
          />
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

test("a double click hitting Stop then Continue only pauses", async () => {
  const { host, action, render, stop } = mount();
  render("A");
  const hits: string[] = [];
  host.addEventListener(
    "click",
    (event) => {
      const button = (event.target as Element).closest("button")!;
      hits.push(button.dataset.testid ?? button.dataset.actionMode!);
    },
    true,
  );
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
