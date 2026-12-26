import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { Composer, attachmentDrafts, sending } from "./Composer.js";
import type { ConversationComposer } from "./ConversationComposer.js";
import { readingViews, cancelTurnStart } from "./readingViews.js";
import { getPendingMessage, setPendingMessage, usePendingMessage } from "./pendingMessage.js";
import { setApplicationPreferences } from "./settings/applicationPreferences.js";
import { planModeOptions } from "./permissions.js";
import type { Action } from "./services.js";
import { PlatformReadProvider } from "./PlatformReadContext.js";

const observed = vi.hoisted(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  return {
    submit: undefined as ((value: string) => unknown) | undefined,
    modifiedSubmit: undefined as ((value: string) => unknown) | undefined,
    reconcile: undefined as (() => void) | undefined,
    approve: undefined as (() => void) | undefined,
    composer: undefined as ComponentProps<typeof ConversationComposer> | undefined,
  };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("./ConversationComposer.js", () => ({
  ConversationComposer: (props: ComponentProps<typeof ConversationComposer>) => {
    observed.composer = props;
    observed.submit = props.onSubmit;
    observed.modifiedSubmit = props.onModifiedSubmit;
    return createElement("div", null, props.topContent, props.leadingActions);
  },
}));
vi.mock("@areal/ui-web", async (importOriginal) => {
  const ui = await importOriginal<typeof import("@areal/ui-web")>();
  return {
    ...ui,
    Button: (props: ComponentProps<typeof ui.Button>) => {
      if (props.children === "recovery.checkOriginal")
        observed.reconcile = props.onClick as () => void;
      if (props.children === "批准并执行") observed.approve = props.onClick as () => void;
      return createElement(ui.Button, props);
    },
  };
});
vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));

function fixture(
  plan = false,
  file = false,
  running = false,
  empty = false,
  web = false,
  persisted = false,
  disconnected = false,
  localExecutionReady: boolean | undefined = undefined,
  hostState: string | undefined = undefined,
  suppressed = false,
) {
  const projectId = crypto.randomUUID();
  const key = `areal-gui:draft:${projectId}:thread`;
  const owner = JSON.stringify([projectId, "thread", false]);
  if (file) attachmentDrafts.set(key, [new File(["image"], "file.txt")]);
  const config = { revision: 1, options: planModeOptions(plan) };
  const thread = {
    id: "thread",
    ...(persisted ? { persistedHistory: true } : {}),
    turns: empty
      ? []
      : [
          {
            id: "old",
            status: running ? "inProgress" : "completed",
            configuration: config,
            items: [{ id: "answer", type: "agentMessage", text: "Ready" }],
          },
        ],
  };
  const action = vi.fn<Action>().mockRejectedValue(
    Object.assign(new Error("response lost"), {
      submissionUnknown: true,
      requestId: "original-request",
    }),
  );
  const pending: { method: string; params: { threadId: string; turnId: string } }[] = [];
  const queues: Record<string, { paused: boolean; pauseReason: string }> = {};
  const render = (stageSend?: ComponentProps<typeof Composer>["stageSend"]) => {
    observed.approve = undefined;
    observed.reconcile = undefined;
    const composer = createElement(Composer, {
      project: {
        id: projectId,
        root: "/preview",
        localExecutionReady,
        ...(suppressed ? { scheduling: { suppressed: true } } : {}),
        ...(web ? { desktopCapabilities: { currentCommands: false } } : {}),
        models: [],
        pending,
        configurations: { thread: config },
        core: { features: { ordinaryTurnSubmit: true } },
        state: {
          connected: !persisted && !disconnected,
          ...(hostState ? { hostState } : {}),
          threads: { thread },
          interactions: {},
          queues,
        },
      },
      thread,
      action: action as Action,
      stageSend,
      executionBlocked: false,
      onPanel: () => {},
      onNew: () => {},
    });
    return renderToStaticMarkup(
      web
        ? createElement(PlatformReadProvider, {
            readOnly: true,
            conversationSubmitReadOnly: false,
            children: composer,
          })
        : composer,
    );
  };
  render();
  return {
    key,
    owner,
    queues,
    pending,
    action,
    render,
    thread,
    setLocalExecutionReady: (value: boolean) => {
      localExecutionReady = value;
    },
  };
}

describe("Composer reading intent across unknown boundaries", () => {
  it("keeps the editor available before the selected thread has a turn or configuration", () => {
    const thread = { id: "opening", turns: [] };
    renderToStaticMarkup(
      createElement(Composer, {
        project: {
          id: crypto.randomUUID(),
          root: "/preview",
          pending: [],
          models: [],
          configurations: {},
          core: { features: { promptPrediction: true } },
          state: { connected: true, threads: { opening: thread } },
        },
        thread,
        action: () => {
          throw new Error("Unexpected command while rendering an opening thread");
        },
        executionBlocked: false,
        onPanel: () => {},
        onNew: () => {},
      }),
    );
    expect(observed.composer?.disabled).toBe(false);
    expect(observed.composer?.nextPrompt).toBeUndefined();
  });
  it.each(["persistedHistory", "staleHistory"])(
    "stages normal sends despite an in-progress turn and compaction in %s",
    async (history) => {
      const f = fixture(false, false, true);
      Object.assign(f.thread, { [history]: true });
      Object.assign(f.thread.turns[0], {
        trace: { activities: [{ kind: "compaction", status: "running" }] },
      });
      const stage = vi.fn(() => () => {});
      localStorage.setItem(f.key, "continue");
      f.render(stage);
      expect(observed.composer?.submitDisabled).toBe(false);
      observed.submit!("continue");
      await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
      expect(stage).toHaveBeenCalledOnce();
      expect(f.action.mock.calls[0][0]).toBe("send");
      await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
      readingViews.delete(f.owner);
    },
  );

  it("marks only the current turn's stop control as busy while awaiting a receipt", () => {
    const f = fixture(false, false, true);
    const markup = () => {
      f.render();
      return renderToStaticMarkup(createElement("div", null, observed.composer?.submitControl));
    };
    f.queues.thread = { paused: true, pauseReason: "stopped" };
    expect(markup()).toContain('aria-label="暂停执行"');
    expect(markup()).not.toContain('disabled=""');
    f.pending.push({ method: "turn/interrupt", params: { threadId: "thread", turnId: "other" } });
    expect(markup()).not.toContain('aria-busy="true"');
    f.pending[0].params.turnId = "old";
    const busy = markup();
    expect(busy).toContain("chat.turn.pauseRequested");
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain('disabled=""');
    expect(f.action).not.toHaveBeenCalled();
    readingViews.delete(f.owner);
  });

  it("continues exactly the stopped turn only on explicit empty submission", async () => {
    const f = fixture();
    f.thread.turns[0].status = "interrupted";
    f.action.mockResolvedValue({ ok: true });
    f.render();
    expect(f.action).not.toHaveBeenCalled();
    expect(observed.composer?.allowSubmitWhenEmpty).toBe(true);
    observed.submit!("");
    await vi.waitFor(() =>
      expect(f.action).toHaveBeenCalledExactlyOnceWith(
        "continue",
        expect.objectContaining({ expectedTurnId: "old", expectedConfigRevision: 1 }),
      ),
    );
    readingViews.delete(f.owner);
  });
  it.each([false, true])(
    "allows editing an unknown draft with disconnected=%s",
    async (disconnected) => {
      const f = fixture(false, false, false, false, false, false, disconnected);
      localStorage.setItem(`${f.key}:pending`, "original-request");
      f.render();
      expect(observed.composer?.disabled).toBe(false);
      expect(observed.composer?.submitDisabled).toBe(true);
      observed.submit!("next draft");
      expect(f.action).not.toHaveBeenCalled();
      f.action.mockResolvedValue({ outcomes: {} });
      if (disconnected) {
        localStorage.removeItem(`${f.key}:pending`);
        readingViews.delete(f.owner);
        return;
      }
      observed.reconcile!();
      await vi.waitFor(() =>
        expect(f.action).toHaveBeenCalledExactlyOnceWith("reconcile", {
          projectId: JSON.parse(f.owner)[0],
          requestId: "original-request",
        }),
      );
      localStorage.removeItem(`${f.key}:pending`);
      readingViews.delete(f.owner);
    },
  );
  it("preserves draft but blocks submit until the local execution owner is ready", async () => {
    const f = fixture(false, false, false, false, false, true, false, false);
    expect(observed.composer?.disabled).toBe(false);
    expect(observed.composer?.submitDisabled).toBe(true);
    observed.submit!("continue");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.action).not.toHaveBeenCalled();
    f.setLocalExecutionReady(true);
    f.render();
    observed.submit!("continue");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    expect(f.action.mock.calls[0][0]).toBe("send");
    readingViews.delete(f.owner);
  });
  it.each(["stopped", "starting", "stopping"])(
    "allows on-demand submit while %s, including paused schedules",
    async (hostState) => {
      const hibernated = fixture(false, false, false, false, false, true, false, false, hostState);
      expect(observed.composer?.disabled).toBe(false);
      observed.submit!("wake on send");
      await vi.waitFor(() => expect(hibernated.action).toHaveBeenCalledOnce());
      expect(hibernated.action.mock.calls[0][0]).toBe("send");
      await vi.waitFor(() => expect(sending.has(hibernated.key)).toBe(false));
      readingViews.delete(hibernated.owner);

      const suppressed = fixture(
        false,
        false,
        false,
        false,
        false,
        true,
        false,
        false,
        hostState,
        true,
      );
      expect(observed.composer?.disabled).toBe(false);
      localStorage.setItem(suppressed.key, "wake while schedules are paused");
      suppressed.render();
      expect(observed.composer?.submitDisabled).toBe(false);
      observed.submit!("wake while schedules are paused");
      await vi.waitFor(() => expect(suppressed.action).toHaveBeenCalledOnce());
      expect(suppressed.action.mock.calls[0][0]).toBe("send");
      await vi.waitFor(() => expect(sending.has(suppressed.key)).toBe(false));
      readingViews.delete(suppressed.owner);
    },
  );
  it.each(["cancel", "timeout", "new draft", "unknown"] as const)(
    "fences a staged send after %s and keeps the original command for unknown outcomes",
    async (outcome) => {
      vi.useFakeTimers();
      const f = fixture(false, false, false, false, false, true);
      try {
        const text = "中文";
        localStorage.setItem(f.key, text);
        let dispatch!: (previousUserIds: string[]) => void;
        let prior: readonly string[] | undefined;
        let commandId!: string;
        const release = vi.fn();
        f.render((projectId, threadId, id, commit) => {
          expect(f.key).toBe(`areal-gui:draft:${projectId}:${threadId}`);
          commandId = id;
          dispatch = commit;
          return release;
        });
        let resume!: () => void;
        const wake = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const sent = vi.fn();
        f.action.mockImplementationOnce(async () => {
          await wake;
          dispatch(["prior"]);
          prior = getPendingMessage(f.key)?.previousUserIds;
          sent();
          throw Object.assign(Error("lost"), { submissionUnknown: true, requestId: commandId });
        });
        observed.submit!(text);
        observed.submit!(text);
        expect(getPendingMessage(f.key)?.text).toBe(text);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.action).toHaveBeenCalledOnce();
        expect(localStorage.getItem(f.key + ":pending")).toBeNull();
        if (outcome === "cancel") getPendingMessage(f.key)!.cancel!();
        if (outcome === "timeout") await vi.advanceTimersByTimeAsync(30000);
        if (outcome === "new draft") {
          localStorage.setItem(f.key + ":version", "2");
          localStorage.setItem(f.key, "new");
        }
        await vi.advanceTimersByTimeAsync(1);
        if (outcome === "cancel" || outcome === "timeout") expect(sending.has(f.key)).toBe(false);
        resume();
        await vi.advanceTimersByTimeAsync(1);
        expect(release).toHaveBeenCalledOnce();
        // 持久化会话统一走 outbox：已捕获的首条消息不因用户继续输入新草稿而被取消；仅 cancel/timeout 会中止派发。
        expect(sent).toHaveBeenCalledTimes(
          outcome === "unknown" || outcome === "new draft" ? 1 : 0,
        );
        if (outcome === "cancel" || outcome === "timeout") {
          expect(localStorage.getItem(f.key)).toBe(text);
        } else if (outcome === "new draft") {
          expect(localStorage.getItem(f.key)).toBe("new");
        } else {
          expect(JSON.parse(localStorage.getItem(f.key + ":pending-outbox") ?? "{}").text).toBe(
            text,
          );
        }
        expect(localStorage.getItem(f.key + ":pending")).toBe(
          outcome === "unknown" || outcome === "new draft" ? commandId : null,
        );
        if (outcome === "unknown") {
          expect(prior).toEqual(["prior"]);
          f.render();
          observed.submit!(text);
          await vi.advanceTimersByTimeAsync(1);
          expect(f.action).toHaveBeenCalledOnce();
        }
      } finally {
        readingViews.delete(f.owner);
        vi.useRealTimers();
      }
    },
  );
  it("keeps the editable draft after a definitive activation block", async () => {
    const f = fixture(false, false, false, false, false, true);
    const text = "continue after unlocking";
    localStorage.setItem(f.key, text);
    f.action.mockRejectedValue(
      Object.assign(Error("activation blocked"), {
        code: "ACTIVATION_BLOCKED",
        causeCode: "storageLocked",
      }),
    );
    await observed.submit!(text);
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    f.render();
    expect(localStorage.getItem(f.key)).toBe(text);
    expect(localStorage.getItem(`${f.key}:pending`)).toBeNull();
    expect(observed.composer?.disabled).toBe(false);
    expect(observed.composer?.submitDisabled).toBe(false);
    readingViews.delete(f.owner);
  });
  it("allows drafting and submitting from persisted history without claiming a live connection", async () => {
    const f = fixture(false, false, false, false, false, true);
    expect(observed.composer?.disabled).toBe(false);
    observed.submit!("wake and continue");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    expect(f.action.mock.calls[0][0]).toBe("send");
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    readingViews.delete(f.owner);
  });
  it.each(["upload", "configure", "send"] as const)(
    "keeps intent only when %s reaches send",
    async (boundary) => {
      const f = fixture(boundary === "configure", boundary === "upload");
      if (boundary === "configure") observed.approve!();
      else observed.submit!("new message");
      await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
      expect(f.action.mock.calls[0][0]).toBe(boundary === "upload" ? "media" : boundary);
      if (boundary === "send")
        expect(readingViews.get(f.owner)?.pendingTurnStart).toMatchObject({
          afterTurnId: "old",
          requestId: "original-request",
        });
      else expect(readingViews.get(f.owner)?.pendingTurnStart).toBeUndefined();
      readingViews.delete(f.owner);
      attachmentDrafts.delete(f.key);
    },
  );
  it("never registers a message while its attachment is uploading or its receipt is unknown", async () => {
    const f = fixture(false, true);
    let reject!: (cause: Error) => void;
    f.action.mockReset().mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    observed.submit!("keep the draft");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    const whileUploading = localStorage.getItem(`${f.key}:pending`);
    reject(
      Object.assign(new Error("upload reply lost"), {
        requestId: "upload-id",
        submissionUnknown: true,
      }),
    );
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    expect(whileUploading).toBeNull();
    expect(localStorage.getItem(`${f.key}:pending`)).toBeNull();
    f.render();
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(f.action.mock.calls.map(([name]) => name)).toEqual(["media"]);
    attachmentDrafts.delete(f.key);
    readingViews.delete(f.owner);
  });
  it("blocks the message when the prepared upload succeeds but its send identity cannot be saved", async () => {
    const f = fixture(false, true);
    const text = "keep my uploaded attachment";
    localStorage.setItem(f.key, text);
    const set = localStorage.setItem.bind(localStorage);
    const storage = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key === `${f.key}:pending`) throw new DOMException("full", "QuotaExceededError");
      set(key, value);
    });
    try {
      f.action.mockResolvedValueOnce({ uri: "areal://blob/file", mimeType: "text/plain" });
      observed.submit!(text);
      await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
      expect(f.action.mock.calls.map(([name]) => name)).toEqual(["media"]);
      expect(localStorage.getItem(`${f.key}:pending`)).toBeNull();
      expect(localStorage.getItem(f.key)).toBe(text);
      expect(attachmentDrafts.get(f.key)).toHaveLength(1);
      f.render();
      expect(observed.composer?.submitDisabled).toBe(false);
    } finally {
      storage.mockRestore();
      attachmentDrafts.delete(f.key);
      readingViews.delete(f.owner);
    }
  });
  it("sends with the saved identity and keeps it when the send reply is lost without an ID", async () => {
    const f = fixture(false, true);
    let recordedAtSend: string | null = null;
    f.action.mockResolvedValueOnce({ uri: "areal://blob/file", mimeType: "text/plain" });
    f.action.mockImplementationOnce(async () => {
      recordedAtSend = localStorage.getItem(`${f.key}:pending`);
      throw Object.assign(new Error("send response lost"), { submissionUnknown: true });
    });
    observed.submit!("keep the original send");
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    expect(f.action.mock.calls.map(([name]) => name)).toEqual(["media", "send"]);
    expect(recordedAtSend).toBeTypeOf("string");
    expect(f.action.mock.calls[1][1]).toMatchObject({ requestId: recordedAtSend });
    expect(localStorage.getItem(`${f.key}:pending`)).toBe(recordedAtSend);
    readingViews.delete(f.owner);
    attachmentDrafts.delete(f.key);
  });
  it("does not recreate reading intent when the reader leaves during upload", async () => {
    const f = fixture(false, true);
    let resolveUpload!: (value: { uri: string; mimeType: string }) => void;
    f.action
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUpload = resolve;
          }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("response lost"), {
          submissionUnknown: true,
          requestId: "original-request",
        }),
      );
    observed.submit!("new message");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    cancelTurnStart(readingViews.get(f.owner)?.pendingTurnStart);
    resolveUpload({ uri: "areal://blob/file", mimeType: "text/plain" });
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    expect(f.action.mock.calls.map(([name]) => name)).toEqual(["media", "send"]);
    expect(readingViews.get(f.owner)?.pendingTurnStart).toBeUndefined();
    readingViews.delete(f.owner);
    attachmentDrafts.delete(f.key);
  });
});

describe("Composer follow-up destination before acceptance", () => {
  it.each([
    { mode: "queue", invert: false, queued: true },
    { mode: "steer", invert: false, queued: false },
    { mode: "queue", invert: true, queued: false },
    { mode: "steer", invert: true, queued: true },
  ] as const)(
    "routes $mode (invert=$invert) without a transient conversation message",
    async ({ mode, invert, queued }) => {
      setApplicationPreferences({ followUp: mode });
      const f = fixture(false, false, true);
      let accept!: (value: Awaited<ReturnType<Action>>) => void;
      f.action.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            accept = resolve;
          }),
      );
      let pendingMessage: unknown;
      function Probe() {
        pendingMessage = usePendingMessage(f.key);
        return null;
      }
      (invert ? observed.modifiedSubmit : observed.submit)!("follow-up message");
      await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
      renderToStaticMarkup(createElement(Probe));
      const intent = readingViews.get(f.owner)?.pendingTurnStart;
      accept({ threadId: "thread" });
      await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
      expect(f.action.mock.calls[0][0]).toBe(queued ? "send" : "steer");
      expect(f.action.mock.calls[0][1]).toMatchObject({ expectedTurnId: "old", enqueue: queued });
      if (queued) expect(pendingMessage).toBeUndefined();
      else expect(pendingMessage).toMatchObject({ text: "follow-up message" });
      expect(intent).toBeUndefined();
      renderToStaticMarkup(createElement(Probe));
      if (queued) expect(pendingMessage).toBeUndefined();
      else expect(pendingMessage).toMatchObject({ text: "follow-up message" });
      setPendingMessage(f.key);
      readingViews.delete(f.owner);
      setApplicationPreferences({ followUp: "queue" });
    },
  );
});

describe("Composer pending attachment visibility", () => {
  it("hides captured attachments during submission and restores them after rejection", async () => {
    const f = fixture(false, true);
    let reject!: (error: Error) => void;
    f.action.mockReset().mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    observed.submit!("message with attachment");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    expect(f.render()).toContain('<div hidden="">');
    expect(attachmentDrafts.get(f.key)).toHaveLength(1);
    reject(new Error("upload rejected"));
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    expect(f.render()).not.toContain('<div hidden="">');
    expect(attachmentDrafts.get(f.key)).toHaveLength(1);
    attachmentDrafts.delete(f.key);
    readingViews.delete(f.owner);
  });
});

describe("Composer receipt before history projection", () => {
  it("keeps a projected outgoing message out of the queue controls and recovers a lost receipt", async () => {
    const f = fixture(false, false, false, true);
    let lose!: (error: Error) => void;
    f.action.mockImplementation(
      () =>
        new Promise((_, reject) => {
          lose = reject;
        }),
    );
    localStorage.setItem(f.key, "outgoing");
    f.render();
    observed.submit!("outgoing");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    const requestId = localStorage.getItem(`${f.key}:pending`);
    expect(requestId).toBeTruthy();
    f.thread.turns.push({
      id: "running",
      status: "inProgress",
      configuration: { revision: 1, options: planModeOptions(false) },
      items: [{ id: "sent", type: "userMessage", text: "outgoing" }],
    });
    f.render();
    const markup = renderToStaticMarkup(
      createElement("div", null, observed.composer?.submitControl),
    );
    expect.soft(markup).toContain('aria-label="暂停执行"');
    expect.soft(markup).not.toContain("chat-send-button");
    expect.soft(observed.reconcile).toBeUndefined();
    localStorage.setItem(`${f.key}:pending`, "another-request");
    f.render();
    expect(observed.reconcile).toBeDefined();
    localStorage.setItem(`${f.key}:pending`, requestId!);
    lose(Object.assign(new Error("lost"), { submissionUnknown: true, requestId }));
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    f.render();
    expect(observed.reconcile).toBeDefined();
    expect(localStorage.getItem(`${f.key}:pending`)).toEqual(requestId);
  });

  it("keeps model selector locked during projection lag while preserving accepted turn binding for follow-up submit", async () => {
    const f = fixture(false, false, false, true);
    f.action
      .mockReset()
      .mockResolvedValueOnce({ threadId: "thread", turnId: "accepted-turn" })
      .mockResolvedValueOnce({ threadId: "thread", queued: true, queueItemId: "q-1" })
      .mockResolvedValueOnce({ threadId: "thread", queued: true, queueItemId: "q-2" });
    observed.submit!("first message");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    localStorage.setItem(f.key, "follow-up message");
    f.render();
    expect(observed.composer?.disabled).toBe(false);
    // 严格按回执身份对账后不再由 awaitingProjection 二次锁死后续发送；模型选择器仍锁定直至投影接管。
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(observed.composer?.modelDisabled).toBe(true);
    // 延迟投影期间的追发必须沿用已接受轮次的 turnId 入队，不得退化为无目标发送。
    await observed.submit!("follow-up message");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledTimes(2));
    expect(f.action.mock.calls[1][0]).toBe("send");
    expect(f.action.mock.calls[1][1]).toMatchObject({
      text: "follow-up message",
      enqueue: true,
      expectedTurnId: "accepted-turn",
    });
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    // 对话列表未挂载、用户消息以历史占位出现时，投影接管后追发仍严格绑定同一轮次。
    const deferred = {
      id: "accepted-user",
      type: "historyDeferred",
      originalType: "userMessage",
      text: "",
    };
    f.thread.turns.push({
      id: "accepted-turn",
      status: "inProgress",
      configuration: { revision: 1, options: planModeOptions(false) },
      items: [deferred],
    });
    localStorage.setItem(f.key, "second follow-up");
    f.render();
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(observed.composer?.modelDisabled).toBe(true);
    await observed.submit!("second follow-up");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledTimes(3));
    expect(f.action.mock.calls[2][0]).toBe("send");
    expect(f.action.mock.calls[2][1]).toMatchObject({
      text: "second follow-up",
      enqueue: true,
      expectedTurnId: "accepted-turn",
    });
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    setPendingMessage(f.key);
    readingViews.delete(f.owner);
  });

  it.each([true, false])(
    "keeps the outgoing message until history replaces it (first=%s)",
    async (first) => {
      const f = fixture(false, false, false, first);
      f.action.mockReset().mockResolvedValue({ threadId: "thread" });
      observed.submit!("second message");
      await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
      let pendingMessage: unknown;
      function Probe() {
        pendingMessage = usePendingMessage(f.key);
        return null;
      }
      renderToStaticMarkup(createElement(Probe));
      expect(pendingMessage).toMatchObject({ text: "second message", accepted: true });
      expect(f.render()).not.toContain('<div hidden="">');
      setPendingMessage(f.key);
      readingViews.delete(f.owner);
    },
  );
});

describe("Host conversation submit capability", () => {
  it("submits from a Web Composer while existing configuration and plan approval stay closed", async () => {
    const f = fixture(true, false, false, false, true);
    expect(observed.approve).toBeUndefined();
    expect(observed.composer?.modelDisabled).toBe(true);
    expect(
      observed.composer?.composerCatalog?.entries.some((entry) =>
        ["plan", "goal"].includes(entry.value),
      ),
    ).toBe(false);
    observed.submit!("web message");
    await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sending.has(f.key)).toBe(false));
    expect(f.action.mock.calls[0][0]).toBe("send");
    expect(f.action.mock.calls[0][1]).toMatchObject({ text: "web message" });
    readingViews.delete(f.owner);
    setPendingMessage(f.key);
  });

  it("keeps permission and submit controls visually enabled while configuring effort, while still blocking concurrent submit", async () => {
    const projectId = crypto.randomUUID();
    const config = {
      revision: 1,
      options: planModeOptions(false),
      permissions: { fullAccessAvailable: true },
    };
    const thread = {
      id: "thread",
      turns: [
        {
          id: "stopped",
          status: "interrupted",
          configuration: config,
          items: [{ id: "answer", type: "agentMessage", text: "Stopped" }],
        },
      ],
    };
    const action = vi.fn<Action>().mockResolvedValue({ ok: true });
    const markup = renderToStaticMarkup(
      createElement(Composer, {
        project: {
          id: projectId,
          root: "/preview",
          models: [],
          pending: [
            {
              method: "areal/thread/configure",
              awaitingResponse: true,
              params: { threadId: "thread", requestId: "cfg-1" },
            },
          ],
          configurations: { thread: config },
          core: { features: { ordinaryTurnSubmit: true, permissionPresets: true } },
          state: {
            connected: true,
            threads: { thread },
            interactions: {},
            queues: {},
          },
        },
        thread,
        action: action as Action,
        executionBlocked: false,
        onPanel: () => {},
        onNew: () => {},
      }),
    );
    expect(observed.composer?.modelPending).toBe(true);
    expect(observed.composer?.submitPending).toBe(true);
    expect(observed.composer?.submitDisabled).toBe(false);
    expect(markup).not.toMatch(/\sdisabled(?=[\s=>])/);
    const submitMarkup = renderToStaticMarkup(
      createElement("div", null, observed.composer?.submitControl),
    );
    expect(submitMarkup).toContain('data-testid="chat-continue-button"');
    expect(submitMarkup).toContain('aria-disabled="true"');
    expect(submitMarkup).not.toMatch(/\sdisabled(?=[\s=>])/);
    observed.submit!("blocked while configuring");
    await Promise.resolve();
    expect(action).not.toHaveBeenCalled();
  });
});
