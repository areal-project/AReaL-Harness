import "@areal/harness-ui/surfaces.css";
import "../Worktree.layout.css";
import "../workspace.layout.css";
import type {} from "@vitest/browser-playwright";
import { colorContrastRatio } from "@areal/ui-tokens/theme";
import { createHostCommandLifecycle, hostCommandOutcome } from "../host-command-lifecycle.js";
import {
  addConversationSelection,
  conversationSelectionScope,
  clearConversationSelections,
} from "../conversationSelectionReference.js";
import { HostClient } from "@areal/client";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { GeneralSettings } from "../settings/DisplaySettings.js";
import { FollowUpContext, setApplicationPreferences } from "../settings/applicationPreferences.js";
import { getPendingMessage, setPendingMessage } from "../pendingMessage.js";
import { markSending } from "./sending.js";
import { sendFirstDraftTurn } from "../draft-composer/sendFirstDraftTurn.js";
import { composerInput } from "../ComposerAttachments.js";
import {
  enqueueDraft,
  listPipelinedPendingDrafts,
  readRetainedPipelinedDraft,
  savePendingDraft,
  savePipelinedPendingDraft,
  readOutbox,
  updateDraft,
} from "./outbox.js";
import { LazyBugReportDialog } from "../views/LazyWorkbenchSettings.js";
import type { PlatformServices } from "../services.js";
import { acceptSnapShot, pinSnapShot } from "../snapshots/drafts.js";
import type { ComposerProps } from "./types.js";
import { readReviewComments, reviewCommentKey, writeReviewComments } from "../reviewComments.js";
import { attachmentDrafts } from "../composerDraftAttachments.js";
import { nextDraftKey } from "../draft-composer/firstTurn.js";
import { DraftComposer } from "../DraftComposer.js";
import { PlatformReadProvider } from "../PlatformReadContext.js";
import { Composer } from "../Composer.js";
import { planModeOptions } from "../permissions.js";
import {
  releaseSettledStops,
  stopConversationTurn,
  turnStoppingSnapshot,
} from "../conversationStop.js";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import {
  PersistentChatPromptEditor,
  usePersistentEditorBridge,
} from "../prompt-editor/PersistentEditorBridge.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import type { Action, Data } from "../services.js";

function mount(readAction = vi.fn(async () => ({ data: [] })) as unknown as Action) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const projectId = crypto.randomUUID();
  const action = vi.fn(async (_name: string, _params: Data) => ({}));
  const render = (
    turnId: string,
    status = "inProgress",
    cards: Data[] = [],
    staleHistory = false,
    options: {
      queue?: Data;
      idleQueueSteer?: boolean;
      deferred?: ComposerProps["deferred"];
      persisted?: boolean;
      stopped?: boolean;
      plan?: boolean;
      parentThreadId?: string;
      warming?: boolean;
      submitOnly?: boolean;
      catalogOnly?: boolean;
      implicit?: boolean;
      stageSend?: ComposerProps["stageSend"];
      outcomes?: Data;
      id?: string;
      configured?: boolean;
      revision?: number;
      followUp?: string;
      pending?: Data[];
      modelId?: string;
      items?: Data[];
    } = {},
  ) => {
    const id = options.id ?? "thread";
    const model = {
      providerId: "test",
      modelId: options.modelId ?? "areal_3d_self_improve_v2_preview",
    };
    const config = {
      model: options.implicit ? null : model,
      ...(options.implicit ? { modelName: "implicit" } : {}),
      revision: options.revision ?? 1,
      parameters: { reasoningEffort: "high" },
      options: options.plan
        ? planModeOptions(true, { permissionPreset: "autoReview" })
        : { permissionPreset: "autoReview" },
      permissions: options.stopped
        ? undefined
        : { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
    };
    const thread = {
      id,
      staleHistory,
      persistedHistory: options.persisted,
      parentThreadId: options.parentThreadId,
      executionLocalReady: options.persisted ? false : undefined,
      turns: [{ id: turnId, status, items: options.items ?? [] }],
    };
    const project = {
      id: projectId,
      outcomes: options.outcomes,
      models:
        options.configured || options.catalogOnly
          ? [
              { ...model, available: true, reasoningEffortOptions: ["low", "high"] },
              ...(options.implicit
                ? [
                    {
                      modelId: "implicit",
                      available: true,
                      reasoningEffortOptions: ["low", "high"],
                    },
                  ]
                : []),
              ...(options.deferred
                ? [
                    {
                      ...model,
                      modelId: "other",
                      available: true,
                      reasoningEffortOptions: ["low", "high"],
                      defaultReasoningEffort: "high",
                    },
                  ]
                : []),
            ]
          : [],
      lastAcceptedModel: options.catalogOnly
        ? { model, modelId: model.modelId, reasoningEffort: "high" }
        : undefined,
      pending: options.pending ?? [],
      configurations: options.configured ? { [id]: config } : {},
      core: {
        features: options.stopped
          ? undefined
          : {
              idleQueueSteer: options.idleQueueSteer,
              ordinaryTurnSubmit: true,
              permissionPresets: true,
            },
      },
      state: {
        connected: !staleHistory && !options.persisted && !options.warming,
        hostState: options.warming ? "starting" : options.stopped ? "stopped" : undefined,
        queues: { [id]: options.queue },
        threads: { [id]: thread },
        interactions: { thread: { data: cards } },
      },
    };
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <PlatformReadProvider readOnly={options.submitOnly} conversationSubmitReadOnly={false}>
            <FollowUpContext.Provider value={options.followUp}>
              <Composer
                key={id}
                deferred={options.deferred}
                stageSend={options.stageSend}
                project={project}
                thread={thread}
                action={action as unknown as Action}
                readAction={readAction}
                onPanel={vi.fn()}
                onNew={vi.fn()}
                executionBlocked={false}
              />
            </FollowUpContext.Provider>
          </PlatformReadProvider>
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
  return {
    host,
    root,
    projectId,
    action,
    render,
    input,
    stop,
    send,
    draftKey: "areal-gui:draft:" + projectId + ":thread",
  };
}

function coldHost(readPhase: "stored" | "accepted" = "stored") {
  const target = { executionProjectId: "checkout", threadId: "thread" };
  const stored = (commandId: string) => ({
    ...target,
    commandId,
    receiptSequence: 1,
    storedAtMs: 10,
    preparationPhase: "stored" as const,
  });
  const send = vi.fn(async (_project: string, id: string, _params: Data) => stored(id));
  const cancel = vi.fn(async (_project: string, commandId: string) => ({
    commandId,
    receiptSequence: 2,
    outcome: "cancelled" as const,
  }));
  // 查询本身不推进命令状态，只有验证入队的用例才在查询时返回已受理。
  const read = vi.fn(async (_project: string, id: string) => {
    if (readPhase === "stored") return stored(id);
    return {
      ...stored(id),
      preparationPhase: "accepted" as const,
      receiptSequence: 2,
      queueItemId: "q",
    };
  });
  const deferred = {
    projectId: "logical",
    executionProjectId: target.executionProjectId,
    commands: {
      hostId: crypto.randomUUID(),
      originalConnection: () => false,
      send,
      cancel,
      read,
      watch: () => () => {},
    },
  };
  return { deferred, send, cancel, read, target };
}

test("cold deferred selectors survive refresh and cancellation restores only the original draft", async () => {
  const { render, host, input, send, action, draftKey } = mount();
  const api = coldHost();
  const options = { configured: true, persisted: true, deferred: api.deferred };
  composerDraftStorage.setItem(draftKey, "你好 **世界**");
  render("a", "completed", [], false, options);
  const model = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!;
  const effort = () => host.querySelector<HTMLButtonElement>('button[aria-label^="选择思考强度"]')!;
  const permission = () => host.querySelector<HTMLButtonElement>('button[aria-label^="更改权限"]')!;
  for (const button of [model(), effort(), permission(), send()])
    expect(button.disabled).toBe(false);
  await userEvent.click(model());
  await userEvent.click(page.getByText("other", { exact: true }));
  await userEvent.click(effort());
  const slider = document.querySelector<HTMLInputElement>(".composer-slider-shell input");
  if (slider) {
    slider.focus();
    await userEvent.keyboard("{Home}");
  } else await userEvent.click(page.getByRole("button", { name: "低", exact: true }));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(permission());
  await userEvent.click(page.getByText("请求审批", { exact: true }));
  render("a", "completed", [], false, {
    ...options,
    persisted: false,
    revision: 8,
    modelId: "late",
  });
  expect(model().textContent).toContain("other");
  expect(effort().ariaLabel).toContain("低");
  expect(permission().ariaLabel).toContain("请求审批");
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [project, id, params] = api.send.mock.calls[0];
  expect(project).toBe("logical");
  expect(params).toMatchObject({
    ...api.target,
    expectedConfigRevision: 1,
    draftRevision: expect.any(Number),
    text: "你好 **世界**",
    model: { providerId: "test", modelId: "other" },
    parameters: { reasoningEffort: "low" },
    options: { permissionPreset: "ask" },
  });
  await vi.waitFor(() => expect(api.read).toHaveBeenCalledWith(project, id, api.target));
  expect(readOutbox(draftKey)[0]?.status).toBe("active");
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  expect(api.cancel).toHaveBeenCalledWith(project, id, api.target);
  await vi.waitFor(() => expect(input().textContent).toContain("世界"));
  expect(readOutbox(draftKey)).toEqual([]);
  expect(action).not.toHaveBeenCalled();
});

test("cold deferred read settles A while B is being edited", async () => {
  const { render, input, send, draftKey } = mount();
  const api = coldHost("accepted");
  const options = { configured: true, persisted: true, deferred: api.deferred };
  composerDraftStorage.setItem(draftKey, "first");
  render("a", "completed", [], false, options);
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  render("b", "completed", [], false, { id: "b" });
  await userEvent.click(input());
  await userEvent.keyboard("second");
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.queueItemId).toBe("q"));
  expect(input().textContent).toBe("second");
  expect(api.read).toHaveBeenCalledWith("logical", api.send.mock.calls[0][1], api.target);
  render("a", "completed", [], false, {
    ...options,
    persisted: false,
    queue: { items: [{ id: "q", status: "pending", text: "first" }] },
  });
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
  expect(input().textContent).not.toContain("second");
});

test.each(["EXPIRED", "TARGET_CHANGED", "FORBIDDEN"])(
  "cold deferred %s restores text and attachments",
  async (code) => {
    const { render, input, send, draftKey, action } = mount();
    const api = coldHost();
    api.send.mockRejectedValueOnce(
      Object.assign(new Error(code), { code, submissionUnknown: false }),
    );
    const file = new File(["note"], "note.txt", { type: "text/plain" });
    attachmentDrafts.set(draftKey, [file]);
    action.mockResolvedValueOnce({ uri: "areal://blob/note", mimeType: "text/plain" });
    composerDraftStorage.setItem(draftKey, "我的草稿");
    render("a", "completed", [], false, {
      configured: true,
      persisted: true,
      deferred: api.deferred,
    });
    await userEvent.click(send());
    await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
    expect(api.send.mock.calls[0][2]).toEqual({
      ...api.target,
      draftRevision: 0,
      expectedConfigRevision: 1,
      text: "我的草稿",
      attachments: [
        { type: "file", url: "areal://blob/note", name: "note.txt", mimeType: "text/plain" },
      ],
    });
    await vi.waitFor(() => expect(input().textContent).toContain("我的草稿"));
    expect(attachmentDrafts.get(draftKey)).toEqual([file]);
    expect(api.read).not.toHaveBeenCalled();
  },
);

test("cold deferred terminal rejection after storage restores the original draft", async () => {
  const { render, input, send, draftKey } = mount();
  const api = coldHost();
  const commands: NonNullable<ComposerProps["deferred"]>["commands"] = {
    ...api.deferred.commands,
    read: async (_project, commandId) => ({
      ...api.target,
      commandId,
      receiptSequence: 2,
      storedAtMs: 10,
      preparationPhase: "rejected",
      error: { code: "EXPIRED", message: "Expired" },
    }),
  };
  composerDraftStorage.setItem(draftKey, "保留原文");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: { ...api.deferred, commands },
  });
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(input().textContent).toContain("保留原文"));
  expect(api.send).toHaveBeenCalledOnce();
});

test("cold deferred cancelRequested keeps the row until a newer accepted event wins", async () => {
  const { render, send, draftKey, input } = mount();
  const api = coldHost();
  const unwatch = vi.fn();
  let cancelRequested = false;
  let publish: Parameters<NonNullable<ComposerProps["deferred"]>["commands"]["watch"]>[2];
  const commands: NonNullable<ComposerProps["deferred"]>["commands"] = {
    ...api.deferred.commands,
    watch: (_id, _target, listener) => {
      publish = listener;
      return unwatch;
    },
    cancel: async (_project, commandId) => {
      cancelRequested = true;
      return { commandId, outcome: "cancelRequested", receiptSequence: 3 };
    },
    read: async (project, commandId) => {
      if (!cancelRequested) return api.read(project, commandId);
      return {
        ...api.target,
        commandId,
        storedAtMs: 10,
        receiptSequence: 2,
        preparationPhase: "cancelled",
      };
    },
  };
  composerDraftStorage.setItem(draftKey, "before");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: { ...api.deferred, commands },
  });
  await userEvent.click(send());
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.preparation?.cancel).toBeUndefined());
  expect(readOutbox(draftKey)[0]?.status).toBe("active");
  expect(readOutbox(draftKey)[0]?.preparation?.unknown).toBe(false);
  const commandId = api.send.mock.calls[0][1];
  publish!({
    ...api.target,
    commandId,
    storedAtMs: 10,
    receiptSequence: 4,
    preparationPhase: "accepted",
    turnId: "accepted",
    cancelRequested: true,
  });
  await vi.waitFor(() =>
    expect(getPendingMessage(draftKey)).toMatchObject({
      accepted: true,
      commandId,
      turnId: "accepted",
    }),
  );
  expect(input().textContent).not.toContain("before");
  expect(readOutbox(draftKey)).toEqual([]);
  expect(unwatch).toHaveBeenCalledOnce();
});

test("cold deferred lost acknowledgement only reads the original command", async () => {
  const { render, send, draftKey, action } = mount();
  const api = coldHost("accepted");
  api.send.mockRejectedValueOnce(new Error("disconnected"));
  composerDraftStorage.setItem(draftKey, "lost");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(send());
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.preparation?.unknown).toBe(true));
  expect(send().disabled).toBe(true);
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.queueItemId).toBe("q"));
  expect(api.read).toHaveBeenCalledWith("logical", api.send.mock.calls[0][1], api.target);
  expect(api.send).toHaveBeenCalledOnce();
  expect(action).not.toHaveBeenCalled();
});

test("cold deferred uses the last catalog before configuration without submitting display defaults", async () => {
  const { host, render, draftKey, send } = mount();
  const api = coldHost();
  composerDraftStorage.setItem(draftKey, "start");
  render("a", "completed", [], false, {
    warming: true,
    submitOnly: true,
    catalogOnly: true,
    modelId: "known",
    deferred: api.deferred,
  });
  expect(host.querySelector('[data-testid="composer-model-trigger"]')?.textContent).toContain(
    "known",
  );
  expect(host.querySelector('button[aria-label^="选择思考强度"]')?.ariaLabel).toContain("高");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label^="更改权限"]')!.disabled).toBe(
    false,
  );
  await userEvent.click(send());
  expect(api.send).not.toHaveBeenCalled();
  expect(composerDraftStorage.getItem(draftKey)).toBe("start");
  render("a", "completed", [], false, {
    warming: true,
    submitOnly: true,
    configured: true,
    revision: 7,
    deferred: api.deferred,
  });
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toEqual({
    ...api.target,
    text: "start",
    draftRevision: 0,
    expectedConfigRevision: 7,
  });
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
});

test("cold deferred selectors are enabled during warm-up before the history arrives", async () => {
  const { render, host } = mount();
  render("a", "completed", [], false, {
    configured: true,
    warming: true,
    deferred: coldHost().deferred,
  });
  expect(
    host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!.disabled,
  ).toBe(false);
});

test.each([
  ["ordinary", { configured: true }],
  ["catalog only", { catalogOnly: true }],
  ["invalid revision", { configured: true, revision: -1 }],
  ["child", { configured: true, parentThreadId: "parent" }],
  ["unnegotiated", { configured: true }],
] as const)("stopped composer prewarms once on focus and typing (%s)", async (kind, options) => {
  const read = vi.fn(async (_name: string, _params: Data) => ({ data: [] }));
  const { render, input, send, projectId } = mount(read as unknown as Action);
  const api = coldHost();
  render("a", "completed", [], false, {
    ...options,
    persisted: true,
    stopped: true,
    deferred: kind === "unnegotiated" ? undefined : api.deferred,
  });
  await userEvent.click(input());
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("connect", { projectId, threadId: "thread" }),
  );
  await userEvent.keyboard("cold message");
  expect(read.mock.calls.filter(([name]) => name === "connect")).toHaveLength(1);
  if (kind === "ordinary") {
    await userEvent.click(send());
    await vi.waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  }
});

test("stopped composer restores live controls without a send", async () => {
  const read = vi.fn(async (_name: string, _params: Data) => ({ data: [] }));
  const { render, input, host, projectId } = mount(read as unknown as Action);
  const api = coldHost();
  const options = { configured: true, plan: true, deferred: api.deferred };
  const exit = () => host.querySelector<HTMLButtonElement>("[data-composer-mode] button")!;
  const fullAccess = () =>
    page.getByText("完全访问", { exact: true }).element().closest('[role="menuitemradio"]')!;
  render("a", "completed", [], false, { ...options, persisted: true, stopped: true });
  expect(exit().disabled).toBe(true);
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  expect(fullAccess().getAttribute("aria-disabled")).toBe("true");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(input());
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("connect", { projectId, threadId: "thread" }),
  );
  render("a", "completed", [], false, options);
  expect(exit().disabled).toBe(false);
  for (const operation of ["skills", "plugins"]) {
    await vi.waitFor(() =>
      expect(read).toHaveBeenCalledWith(
        "manage",
        expect.objectContaining({ projectId, operation }),
      ),
    );
  }
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  expect(fullAccess().getAttribute("aria-disabled")).not.toBe("true");
  expect(api.send).not.toHaveBeenCalled();
});

test("cold deferred fallback uses ordinary send when negotiation is absent", async () => {
  const { render, send, draftKey, action, host } = mount();
  composerDraftStorage.setItem(draftKey, "ordinary");
  render("a", "completed", [], false, { configured: true, persisted: true, warming: true });
  expect(host.querySelector<HTMLButtonElement>('button[aria-label^="更改权限"]')!.disabled).toBe(
    true,
  );
  await userEvent.click(send());
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith("send", expect.objectContaining({ text: "ordinary" })),
  );
});

test("cold deferred returning to the implicit model omits the overridden choice", async () => {
  const { render, host, draftKey, send } = mount();
  const api = coldHost();
  composerDraftStorage.setItem(draftKey, "reset");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    implicit: true,
    deferred: api.deferred,
  });
  const model = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!;
  await userEvent.click(model());
  await userEvent.click(page.getByRole("tab", { name: "test" }));
  await userEvent.click(page.getByText("other", { exact: true }));
  expect(model().textContent).toContain("other");
  await userEvent.click(model());
  await userEvent.click(page.getByRole("tab", { name: "服务默认" }));
  await userEvent.click(page.getByText("implicit", { exact: true }));
  expect(model().textContent).toContain("implicit");
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toEqual({
    ...api.target,
    text: "reset",
    draftRevision: 0,
    expectedConfigRevision: 1,
  });
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
});

test("cold deferred upload failure identifies the original file before any send", async () => {
  const { render, host, draftKey, send, action, input } = mount();
  const api = coldHost();
  const file = new File(["note"], "note.txt", { type: "text/plain" });
  attachmentDrafts.set(draftKey, [file]);
  composerDraftStorage.setItem(draftKey, "original");
  action.mockRejectedValueOnce(
    Object.assign(new Error("note.txt: unavailable"), { code: "ATTACHMENT_UNSUPPORTED" }),
  );
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(send());
  await vi.waitFor(() => expect(host.textContent).toContain("note.txt: "));
  expect(input().textContent).toContain("original");
  expect(attachmentDrafts.get(draftKey)).toEqual([file]);
  expect(api.send).not.toHaveBeenCalled();
});

test("cold deferred reload reads persisted identity and settles only a matching accepted turn", async () => {
  const requestId = crypto.randomUUID();
  const api = coldHost();
  const read = vi.fn(async () => ({}));
  const { render, draftKey, projectId, input, action } = mount(read as unknown as Action);
  localStorage.setItem(draftKey + ":pending", requestId);
  localStorage.setItem(
    draftKey + ":pending-outbox",
    JSON.stringify({
      requestId,
      id: "saved",
      text: "before reload",
      steer: false,
      context: { comments: [], references: [], skills: [], plugins: [] },
    }),
  );
  composerDraftStorage.setItem(draftKey, "next");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId }));
  const receipt = {
    ...api.target,
    commandId: requestId,
    storedAtMs: 1,
    receiptSequence: 1,
    preparationPhase: "preparing",
  };
  for (const result of [
    receipt,
    { ...receipt, receiptSequence: 2, preparationPhase: "accepted", turnId: "turn" },
  ]) {
    render("a", "completed", [], false, {
      configured: true,
      deferred: api.deferred,
      outcomes: { [requestId]: hostCommandOutcome(result, requestId) },
    });
    if (result === receipt) expect(localStorage.getItem(draftKey + ":pending")).toBe(requestId);
  }
  await vi.waitFor(() => expect(localStorage.getItem(draftKey + ":pending")).toBeNull());
  expect(localStorage.getItem(draftKey + ":pending-outbox")).toBeNull();
  expect(input().textContent).toBe("next");
  expect(action).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "cold deferred notFound uncertainty %s on original connection %s never resubmits",
  async (submissionUnknown, originalConnection) => {
    const { render, draftKey, send, input, host } = mount();
    const api = coldHost("accepted");
    api.send.mockRejectedValueOnce(
      Object.assign(new Error("lost"), { clientCode: "DISCONNECTED" }),
    );
    let reads = 0;
    const commands: NonNullable<ComposerProps["deferred"]>["commands"] = {
      ...api.deferred.commands,
      originalConnection: () => originalConnection,
      read: async (project, commandId) => {
        reads++;
        if (reads === 1) return { commandId, admissionState: "notFound", submissionUnknown };
        return api.read(project, commandId);
      },
    };
    composerDraftStorage.setItem(draftKey, "original");
    render("a", "completed", [], false, {
      configured: true,
      persisted: true,
      deferred: { ...api.deferred, commands },
    });
    await userEvent.click(send());
    if (submissionUnknown || originalConnection) {
      await vi.waitFor(() => expect(reads).toBe(1));
      await vi.waitFor(() => expect(host.textContent).toContain("检查操作状态"));
      expect(localStorage.getItem(draftKey + ":pending")).toBe(api.send.mock.calls[0][1]);
      await userEvent.click(page.getByRole("button", { name: "检查操作状态" }));
      await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.queueItemId).toBe("q"));
      expect(api.read).toHaveBeenCalledWith("logical", api.send.mock.calls[0][1]);
    } else {
      await vi.waitFor(() => expect(input().textContent).toBe("original"));
      expect(readOutbox(draftKey)).toEqual([]);
      expect(send().disabled).toBe(false);
    }
    expect(api.send).toHaveBeenCalledOnce();
    expect(localStorage.getItem(draftKey + ":pending")).toBeNull();
  },
);

test("cold deferred cancel queues an immediate read behind a stale in-flight reply", async () => {
  const { render, draftKey, send } = mount();
  const api = coldHost("accepted");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const commands: NonNullable<ComposerProps["deferred"]>["commands"] = {
    ...api.deferred.commands,
    cancel: async (_p, commandId) => ({
      commandId,
      receiptSequence: 3,
      outcome: "cancelRequested",
    }),
    read: async (p, id) => {
      if (++reads === 1) {
        await held;
        return { ...(await api.read(p, id)), receiptSequence: 2 };
      }
      return { ...(await api.read(p, id)), receiptSequence: 4 };
    },
  };
  composerDraftStorage.setItem(draftKey, "queued");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: { ...api.deferred, commands },
  });
  await userEvent.click(send());
  await vi.waitFor(() => expect(reads).toBe(1));
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  release();
  await vi.waitFor(() => expect(reads).toBe(2), { timeout: 300 });
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.queueItemId).toBe("q"));
});

test("cold deferred cancel keeps a newer draft without a failed row", async () => {
  const { render, draftKey, send, input } = mount();
  const api = coldHost();
  composerDraftStorage.setItem(draftKey, "original");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(send());
  await userEvent.click(input());
  await userEvent.keyboard("newer");
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
  expect(input().textContent).toBe("newer");
});

test("cold deferred rejection while B is active restores A and clears the stale revision", async () => {
  const { render, draftKey, send, input, action } = mount();
  const api = coldHost();
  let reject!: (error: Error) => void;
  api.send.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  composerDraftStorage.setItem(draftKey, "first");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  await userEvent.click(page.getByText("请求审批", { exact: true }));
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  render("b", "completed", [], false, { id: "b" });
  await userEvent.click(input());
  await userEvent.keyboard("second");
  reject(Object.assign(new Error("changed"), { code: "TARGET_CHANGED", submissionUnknown: false }));
  await vi.waitFor(() => expect(composerDraftStorage.getItem(draftKey)).toBe("first"));
  expect(input().textContent).toBe("second");
  render("a", "completed", [], false, { configured: true, revision: 8, deferred: api.deferred });
  await vi.waitFor(() => expect(input().textContent).toBe("first"));
  await userEvent.click(send());
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith("send", expect.objectContaining({ text: "first" })),
  );
  expect(api.send).toHaveBeenCalledOnce();
});

test("cold deferred retry uses a new connection and configuration when another draft prevents restoration", async () => {
  const { render, draftKey, send, input } = mount();
  const api = coldHost(),
    next = coldHost();
  next.deferred.commands.hostId = api.deferred.commands.hostId;
  let reject!: (error: Error) => void;
  api.send.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  composerDraftStorage.setItem(draftKey, "original");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(send());
  await userEvent.click(input());
  await userEvent.keyboard("newer");
  reject(Object.assign(new Error("expired"), { code: "EXPIRED", submissionUnknown: false }));
  await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.status).toBe("failed"));
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    revision: 8,
    deferred: next.deferred,
  });
  await userEvent.click(page.getByRole("button", { name: "重试 original" }));
  await vi.waitFor(() => expect(next.send).toHaveBeenCalledOnce());
  expect(next.send.mock.calls[0][2].expectedConfigRevision).toBe(8);
  expect(api.send).toHaveBeenCalledOnce();
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
  expect(input().textContent).toBe("newer");
});

test.each(["quote", "comment"])(
  "cold deferred dirty permissions block %s live sends until explicitly reset",
  async (kind) => {
    const { render, host, draftKey, projectId, send, input, action } = mount();
    const api = coldHost();
    const scope = conversationSelectionScope(projectId, "thread");
    onTestFinished(() => clearConversationSelections(scope));
    if (kind === "comment")
      writeReviewComments(reviewCommentKey(projectId, "thread"), {
        comments: [
          {
            id: "c",
            path: "a.ts",
            root: "/work",
            scope: "branch",
            ref: "main",
            token: "token",
            head: "head",
            base: "base",
            side: "additions",
            start: 1,
            end: 1,
            snippet: "line",
            body: "fix",
          },
        ],
        attachedIds: ["c"],
      });
    else
      addConversationSelection(scope, {
        id: "r",
        sourceSessionId: "src",
        sourceRowId: "row",
        contentType: "user",
        text: "quote",
      });
    composerDraftStorage.setItem(draftKey, "quoted");
    render("a", "completed", [], false, {
      configured: true,
      persisted: true,
      deferred: api.deferred,
    });
    await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
    await userEvent.click(page.getByText("请求审批", { exact: true }));
    render("a", "completed", [], false, { configured: true, revision: 8, deferred: api.deferred });
    await userEvent.click(send());
    expect(action).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
    expect(input().textContent).toBe("quoted");
    expect(host.textContent).toContain("尚未应用");
    await userEvent.click(page.getByRole("button", { name: "重置选择" }));
    await userEvent.click(send());
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        "send",
        expect.objectContaining({
          text: "quoted",
          [kind === "comment" ? "contextParts" : "conversationQuotes"]: expect.any(Array),
        }),
      ),
    );
  },
);

test("cold deferred dirty permissions block Continue", async () => {
  const { render, host, action } = mount();
  const api = coldHost();
  render("a", "interrupted", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  await userEvent.click(page.getByText("请求审批", { exact: true }));
  render("a", "interrupted", [], false, { configured: true, revision: 8, deferred: api.deferred });
  await userEvent.click(
    host.querySelector<HTMLButtonElement>('[data-testid="chat-continue-button"]')!,
  );
  expect(action).not.toHaveBeenCalled();
  expect(host.textContent).toContain("尚未应用");
});

test("cold deferred validates draft counter and rebases an explicit warm re-edit", async () => {
  const { render, draftKey, send } = mount();
  const api = coldHost();
  composerDraftStorage.setItem(draftKey, "first");
  composerDraftStorage.setItem(draftKey + ":version", "bad");
  render("a", "completed", [], false, {
    configured: true,
    persisted: true,
    deferred: api.deferred,
  });
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  await userEvent.click(page.getByText("请求审批", { exact: true }));
  render("a", "completed", [], false, { configured: true, revision: 8, deferred: api.deferred });
  await userEvent.click(page.getByRole("button", { name: /更改权限/ }));
  const full = [...document.querySelectorAll('[role="menuitemradio"]')].find((el) =>
    el.textContent?.includes("完全访问"),
  );
  expect(full).toBeTruthy();
  expect(full?.getAttribute("aria-disabled")).not.toBe("true");
  await userEvent.click(page.getByText("帮我审批", { exact: true }));
  await userEvent.click(send());
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toMatchObject({
    draftRevision: 0,
    expectedConfigRevision: 8,
    options: { permissionPreset: "autoReview" },
  });
  await userEvent.click(page.getByRole("button", { name: "取消发送" }));
  await vi.waitFor(() => expect(readOutbox(draftKey)).toEqual([]));
});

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

test("typing into Lexical after Stop clears the 500ms post-Stop click guard for Send", async () => {
  const { host, action, render, input, stop, send } = mount();
  render("A");
  action.mockImplementationOnce(async () => {
    render("A", "interrupted");
    return {};
  });
  await userEvent.click(stop());
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="chat-continue-button"]')).toBeTruthy(),
  );
  // Lexical 在 beforeinput 阶段 preventDefault，不会派发原生 input 事件；输入新草稿仍须解除 post-Stop 防误点锁。
  await userEvent.fill(input(), "new prompt after pause");
  await vi.waitFor(() => expect(send()).toBeTruthy());
  expect(send().disabled).toBe(false);
  await userEvent.click(send());
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "send",
      expect.objectContaining({ text: "new prompt after pause" }),
    ),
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

function mountNewChat(openGate?: Promise<object>) {
  const create = deferredReceipt();
  const first = deferredReceipt();
  const skill = { id: "s1", name: "S1", revision: "1", source: "test", description: "" };
  const read = vi.fn(async (name: string, params: Data) => {
    if (name === "create") return create.promise;
    if (params.operation === "skill") return { dataBase64: btoa("instructions"), eof: true };
    return { data: [], defaultSelection: [skill] };
  });
  const view = mount(read as unknown as Action);
  const { root, projectId, action, render } = view;
  const newKey = "areal-gui:draft:" + projectId + ":new";
  const onOpen = vi.fn(async () => {
    if (openGate) await openGate;
    render("A", "completed", [], false, { configured: true });
  });
  const project = {
    id: projectId,
    root: "/workspace",
    pending: [],
    profiles: [],
    state: { connected: true },
    core: { features: { permissionPresets: true } },
    models: [{ providerId: "test", modelId: "model", enabled: true }],
  };
  localStorage.setItem(newKey + ":model", "test/model");
  action.mockImplementationOnce(() => first.promise);
  const open = (outcomes: Data = {}, connected = true) =>
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <DraftComposer
            project={{ ...project, outcomes, state: { connected } }}
            backendReady
            action={action as unknown as Action}
            readAction={read as unknown as Action}
            onOpen={onOpen}
            onPanel={vi.fn()}
          />
        </ApplicationIntlProvider>,
      ),
    );
  return { ...view, newKey, open, onOpen, read, create, first, skill };
}

test("creation timeout keeps the draft locked on same-connection notFound until reconnect", async () => {
  const { host, input, send, newKey, projectId, open, read, onOpen } = mountNewChat();
  let connection = { connection: "ready", identity: { hostId: "host", connectionId: "original" } };
  const commandStatus = vi.fn(async (_project: string, commandId: string) => ({
    commandId,
    admissionState: "notFound",
    submissionUnknown: true,
  }));
  const commands = createHostCommandLifecycle(
    { snapshot: () => connection, commandStatus, writable: () => false } as unknown as HostClient,
    () => undefined,
    vi.fn(),
  );
  read.mockImplementation(async (name, { requestId }) => {
    if (name === "create")
      return commands.admitTracked(
        "host",
        projectId,
        {
          commandId: requestId,
          admissionState: "unknown",
          clientCode: "TIMEOUT",
          transportError: "Host command timed out",
        },
        { requestId, method: "areal/thread/start", target: { kind: "project" } },
        connection.identity.connectionId,
      );
    if (name === "reconcile")
      return commands.reconcile({ id: projectId, configurations: {} }, requestId, projectId);
    return { state: "missing" };
  });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(commandStatus).toHaveBeenCalledOnce());
  const requestId = read.mock.calls.find(([name]) => name === "create")![1].requestId;
  expect(commandStatus).toHaveBeenCalledWith(projectId, requestId);
  expect(localStorage.getItem(newKey + ":pending-create")).toBe(requestId);
  expect(localStorage.getItem(newKey + ":pending-create-request")).toBeTruthy();
  expect(input().textContent).not.toContain("first");
  expect(host.textContent).not.toContain("已恢复草稿");
  expect(send().disabled).toBe(true);
  open({}, false);
  connection = { connection: "ready", identity: { hostId: "host", connectionId: "next" } };
  open();
  await vi.waitFor(() => expect(host.textContent).toContain("已恢复草稿"));
  expect(commandStatus).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(newKey + ":pending-create")).toBeNull();
  expect(input().textContent).toBe("first");
  expect(send().disabled).toBe(false);
  expect(read.mock.calls.filter(([name]) => name === "create")).toHaveLength(1);
  expect(onOpen).not.toHaveBeenCalled();
});

test("creation notFound after reconnect restores first and keeps pipelined follow-ups editable", async () => {
  const { host, action, input, newKey, open, create, read, onOpen } = mountNewChat();
  const second = deferredReceipt();
  const third = deferredReceipt();
  action.mockReset().mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const requestId = read.mock.calls.find(([name]) => name === "create")![1].requestId;
  await userEvent.keyboard("2{Enter}");
  await userEvent.keyboard("3{Enter}");
  expect(action.mock.calls).toEqual(
    ["2", "3"].map((text) => [
      "send",
      expect.objectContaining({ creationCommandId: requestId, text }),
    ]),
  );
  const lost = (id: string) =>
    Object.assign(new Error("Host disconnected"), {
      requestId: id,
      clientCode: "DISCONNECTED",
      submissionUnknown: true,
    });
  open({}, false);
  read.mockImplementation(async (name) =>
    name === "reconcile"
      ? { outcomes: { [requestId]: { admissionState: "notFound" } } }
      : { data: [] },
  );
  create.reject(lost(requestId));
  second.reject(lost(action.mock.calls[0][1].requestId));
  await vi.waitFor(() => expect(getPendingMessage(newKey)).toBeFalsy());
  expect(readOutbox(newKey).map((row) => row.status)).toEqual(["unknown", "active"]);
  open();
  await vi.waitFor(() => expect(host.textContent).toContain("已恢复草稿"));
  expect(input().textContent).toBe("first");
  const failed = () =>
    Array.from(
      host.querySelectorAll('[data-delivery="failed"] .composer-queue-copy'),
      (row) => row.textContent,
    );
  expect(failed()).toEqual(["2", "3"]);
  third.reject(lost(action.mock.calls[1][1].requestId));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(failed()).toEqual(["2", "3"]);
  expect(listPipelinedPendingDrafts(newKey)).toEqual([]);
  for (const text of ["2", "3"]) {
    expect(page.getByRole("button", { name: "删除 " + text }).element()).toBeEnabled();
    await page.getByRole("button", { name: "编辑 " + text }).click();
    expect(input().textContent).toContain(text);
  }
  expect(input().textContent).toContain("first");
  expect(input().textContent).toContain("2");
  expect(readOutbox(newKey)).toEqual([]);
  expect(action).toHaveBeenCalledTimes(2);
  expect(onOpen).not.toHaveBeenCalled();
  expect(read.mock.calls.filter(([name]) => name === "create")).toHaveLength(1);
});

test.each(["accepted", "notFound", "unsent"])(
  "creation recovery after disconnect preserves the first draft and waiting rows (%s)",
  async (state) => {
    const { host, action, input, send, projectId, newKey, open, onOpen, create, read } =
      mountNewChat();
    action.mockReset().mockResolvedValue({ turnId: "follow" });
    open();
    await userEvent.click(input());
    await userEvent.keyboard("first{Enter}");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
    const requestId = read.mock.calls.find(([name]) => name === "create")![1].requestId;
    for (const text of ["2", "3", "4", "5"]) {
      enqueueDraft(newKey, {
        id: crypto.randomUUID(),
        creationCommandId: requestId,
        text,
        status: "waiting",
        files: [],
        steer: false,
        context: { skills: [], plugins: [], references: [], comments: [] },
      });
    }
    await userEvent.keyboard("next");
    open({}, false);
    read.mockImplementation(async (name) =>
      name === "reconcile"
        ? {
            outcomes: {
              [requestId]: hostCommandOutcome(
                {
                  commandId: requestId,
                  admissionState: state,
                  ...(state === "accepted"
                    ? { method: "session.create", threadId: "thread", turnId: "A" }
                    : {}),
                },
                requestId,
              ),
            },
          }
        : { data: [] },
    );
    create.reject(
      Object.assign(new Error("offline"), {
        requestId,
        clientCode: "DISCONNECTED",
        submissionUnknown: state !== "unsent",
      }),
    );
    await vi.waitFor(() => expect(getPendingMessage(newKey)).toBeFalsy());
    expect(read).not.toHaveBeenCalledWith("reconcile", expect.anything());
    open();
    if (state === "accepted") {
      await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(projectId, "thread"));
      expect(onOpen).toHaveBeenCalledOnce();
      await vi.waitFor(() =>
        expect(
          action.mock.calls.filter(([name]) => name === "send").map(([, params]) => params.text),
        ).toEqual(["2", "3", "4", "5"]),
      );
      expect(input().textContent).toBe("next");
    } else {
      await vi.waitFor(() =>
        expect(localStorage.getItem(newKey + ":pending-create-request")).toBeNull(),
      );
      expect(input().textContent).toContain("first");
      expect(input().textContent).toContain("next");
      expect(send().disabled).toBe(false);
      expect(readOutbox(newKey).map(({ status }) => status)).toEqual(Array(4).fill("failed"));
      expect(host.textContent).not.toContain("工作树");
      expect(action).not.toHaveBeenCalled();
      if (state === "notFound") {
        expect(host.textContent).toContain("已恢复草稿");
        await page.getByRole("button", { name: "关闭提示" }).click();
        expect(host.textContent).not.toContain("已恢复草稿");
      }
    }
    expect(read.mock.calls.filter(([name]) => name === "create")).toHaveLength(1);
    expect(read.mock.calls.filter(([name]) => name === "reconcile")).toHaveLength(
      state === "unsent" ? 0 : 1,
    );
    expect(read).not.toHaveBeenCalledWith(
      "workspace",
      expect.objectContaining({ operation: "worktreeRead" }),
    );
  },
);

test.each(["pending", "creating", "missing", "ready", "empty", "mismatch"])(
  "creation recovery requires explicit absence or matching completion (%s)",
  async (state) => {
    const { host, action, input, send, projectId, newKey, open, onOpen, read } = mountNewChat();
    const requestId = crypto.randomUUID();
    const worktree = !["pending", "empty"].includes(state);
    const frozen = {
      requestId,
      projectId,
      ...(worktree ? { worktree: { mode: "worktree" } } : {}),
    };
    localStorage.setItem(newKey + ":pending-create-request", JSON.stringify(frozen));
    composerDraftStorage.setItem(newKey, "first");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    onTestFinished(() => confirm.mockRestore());
    read.mockImplementation(async (name) => {
      if (name === "reconcile")
        return {
          outcomes:
            state === "empty"
              ? {}
              : { [requestId]: { admissionState: worktree ? "notFound" : "pending" } },
        };
      if (name === "workspace")
        return {
          state: state === "mismatch" ? "ready" : state,
          kind: "thread",
          projectId,
          requestId: state === "mismatch" ? "different" : requestId,
          threadId: "thread",
        };
      return { data: [] };
    });
    open();
    await vi.waitFor(() =>
      expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId }),
    );
    if (worktree)
      expect(read).toHaveBeenCalledWith("workspace", {
        projectId,
        operation: "worktreeRead",
        requestId,
      });
    if (state === "ready")
      await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(projectId, "thread"));
    else if (state === "missing") {
      await vi.waitFor(() => expect(host.textContent).toContain("已恢复草稿"));
      expect(input().textContent).toBe("first");
    } else {
      expect(send().disabled).toBe(true);
      expect(localStorage.getItem(newKey + ":pending-create-request")).toBe(JSON.stringify(frozen));
      expect(onOpen).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "保留原结果，返回草稿" }).click();
      expect(localStorage.getItem(newKey + ":retained-create:" + requestId)).toBeTruthy();
    }
    expect(localStorage.getItem(newKey + ":pending-create-request")).toBeNull();
    expect(read.mock.calls.filter(([name]) => name === "reconcile")).toHaveLength(1);
    expect(read).not.toHaveBeenCalledWith("create", expect.anything());
    expect(action).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  },
);

test("creation recovery ignores a late notFound across reconnects and preserves pending Stop", async () => {
  const { projectId, newKey, open, read, onOpen, action } = mountNewChat();
  const requestId = crypto.randomUUID();
  const first = deferredReceipt();
  const second = deferredReceipt();
  const missing = { outcomes: { [requestId]: { admissionState: "notFound" } } };
  let checks = 0;
  localStorage.setItem(
    newKey + ":pending-create-request",
    JSON.stringify({ projectId, requestId, firstMessage: { text: "first" } }),
  );
  read.mockImplementation(async (name) => {
    if (name === "reconcile") return ++checks === 1 ? first.promise : second.promise;
    return { state: "missing" };
  });
  open();
  open({}, false);
  open();
  expect(checks).toBe(2);
  first.resolve(missing);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(localStorage.getItem(newKey + ":pending-create-request")).toBeTruthy();
  localStorage.setItem(newKey + ":pending-create-stop", requestId);
  second.resolve(missing);
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "检查操作状态" }).element()).not.toBeDisabled(),
  );
  expect(localStorage.getItem(newKey + ":pending-create-request")).toBeTruthy();
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(requestId);
  expect(onOpen).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

test.each(["accepted", "rejected", "blurred", "create rejected", "create unknown", "unknown"])(
  "new chat keeps the next draft and only transfers owned focus (%s)",
  async (mode) => {
    const { host, action, input, send, draftKey, newKey, open, create, first, read } =
      mountNewChat();
    // 1-RTT 普通纯文本直发无二次 session.send；仅 rejected/unknown 借 pasted-text 走 2-step 校验二次发送分支。
    const usesTwoStep = mode === "rejected" || mode === "unknown";
    if (usesTwoStep) attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "clip" }]);
    open();
    await userEvent.click(input());
    await userEvent.keyboard("1{Enter}");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
    const createParams = read.mock.calls.find(([name]) => name === "create")?.[1] as Data;
    if (usesTwoStep) {
      expect(createParams.firstMessage).toBeUndefined();
    } else {
      expect(createParams.firstMessage).toEqual({ text: "1" });
      expect(host.querySelector('[data-testid="pending-message"]')?.textContent).toContain(
        "正在发送消息",
      );
    }
    await userEvent.keyboard("2");
    expect(input().textContent).toBe("2");
    expect(read.mock.calls.filter(([name]) => name === "create")).toHaveLength(1);
    expect(action).not.toHaveBeenCalled();
    const other = document.createElement("input");
    document.body.append(other);
    onTestFinished(() => other.remove());
    if (mode === "blurred" || mode.startsWith("create")) other.focus();
    if (mode.startsWith("create")) {
      create.reject(
        Object.assign(new Error("offline"), { submissionUnknown: mode === "create unknown" }),
      );
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="pending-message"]')).toBeNull(),
      );
      if (mode === "create rejected") {
        expect(input().textContent).toContain("1");
        expect(input().textContent).toContain("2");
      } else {
        // 1-RTT 建会 UNKNOWN 时首发可能已落盘，绝不把已派发原文回填为未发送草稿。
        expect(localStorage.getItem(newKey + ":pending-create")).toBe(createParams.requestId);
        expect(input().textContent).not.toContain("1");
      }
      expect(document.activeElement).toBe(other);
      return;
    }
    if (usesTwoStep) {
      create.resolve({ threadId: "thread" });
      await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
    } else {
      create.resolve({
        threadId: "thread",
        commandId: createParams.requestId,
        turnId: "A",
        configRevision: 1,
      });
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="pending-message"]')).toBeNull(),
      );
    }
    await vi.waitFor(() => expect(input().textContent).toBe("2"));
    expect(document.activeElement).toBe(mode === "blurred" ? other : input());
    if (mode !== "blurred") {
      await userEvent.keyboard("3");
      expect(input().textContent).toBe("23");
    }
    if (usesTwoStep) {
      expect(action.mock.calls.map(([, params]) => params.text)).toEqual(["1\n\nclip"]);
      first.reject(Object.assign(new Error("offline"), { submissionUnknown: mode === "unknown" }));
      const status = mode === "unknown" ? "unknown" : "failed";
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-delivery="' + status + '"] .composer-queue-copy')?.textContent,
        ).toBe("1"),
      );
      expect(input().textContent).toBe("23");
      if (mode === "unknown") {
        expect(localStorage.getItem(draftKey + ":pending")).toBe(action.mock.calls[0][1].requestId);
        await userEvent.keyboard("{Enter}");
        expect(action).toHaveBeenCalledOnce();
      }
      return;
    }
    // 1-RTT 首发已随 session.create(firstMessage) 落盘，0 次多余 session.send，pendingMessage 直接带权威 turnId。
    await vi.waitFor(() =>
      expect(getPendingMessage(draftKey)).toMatchObject({
        accepted: true,
        commandId: createParams.requestId,
        turnId: "A",
        text: "1",
      }),
    );
    expect(action).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(send()?.disabled).toBe(false));
    if (mode === "blurred") {
      expect(document.activeElement).toBe(other);
      return;
    }
    expect(input().textContent).toBe("23");
    action.mockReset().mockResolvedValueOnce({ turnId: "B" });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(action.mock.calls.map(([, params]) => params.text)).toEqual(["23"]),
    );
  },
);

test.each(["accepted", "rejected", "empty", "unknown", "new context", "new context rejected"])(
  "first turn owns its skill, review and attachment across handoff (%s)",
  async (mode) => {
    const {
      host,
      projectId,
      action,
      render,
      input,
      send,
      draftKey,
      newKey,
      open,
      create,
      first,
      skill,
      read,
    } = mountNewChat();
    const comment = {
      id: "c1",
      path: "a.ts",
      root: "/workspace",
      scope: "task",
      ref: "",
      token: "version",
      head: "head",
      base: "base",
      side: "additions" as const,
      start: 1,
      end: 1,
      snippet: "code",
      body: "check this",
    };
    const reviewKey = reviewCommentKey(projectId, "thread");
    writeReviewComments(reviewCommentKey(projectId, "new"), {
      comments: [comment],
      attachedIds: [comment.id],
    });
    localStorage.setItem(newKey + ":skills", JSON.stringify([skill]));
    attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "clipboard" }]);
    open();
    await userEvent.click(input());
    await userEvent.keyboard("1{Enter}");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
    const newer = mode.startsWith("new context");
    if (!newer && mode !== "empty") await userEvent.keyboard("2");
    create.resolve({ threadId: "thread" });
    await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
    const original = action.mock.calls[0][1];
    expect(original.text).toContain('1\n\nclipboard\n\n<skill name="S1"');
    expect(original.contextParts).toEqual([{ type: "reviewComment", comment }]);
    const tag = () => host.querySelector(".composer-skill-tag");
    const review = () => host.querySelector(".review-comment-attachment");
    const attachment = () => host.querySelector('[data-testid="composer-attachment"]');
    expect(tag()).toBeNull();
    expect(review()).toBeNull();
    expect(attachment()).toBeNull();
    const nextSkill = { ...skill, id: "s2", name: "S2" };
    const nextPlugin = { id: "p2@test", digest: "2", name: "P2", skills: [], mcpServers: [] };
    if (newer) {
      if (mode === "new context") await userEvent.keyboard("[[@P2](plugin://p2@test)");
      localStorage.setItem(draftKey + ":skills", JSON.stringify([nextSkill]));
      if (mode === "new context")
        localStorage.setItem(draftKey + ":plugins", JSON.stringify([nextPlugin]));
      attachmentDrafts.set(draftKey, [{ kind: "pasted-text", text: "next file" }]);
      writeReviewComments(reviewKey, {
        comments: [comment, { ...comment, id: "c2" }],
        attachedIds: ["c2"],
      });
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: draftKey }));
    }
    const { requestId } = original;
    if (mode === "unknown") {
      first.reject(
        Object.assign(Error("lost"), {
          code: "SUBMISSION_UNKNOWN",
          submissionUnknown: true,
          requestId,
        }),
      );
      await vi.waitFor(() => expect(host.querySelector('[data-delivery="unknown"]')).toBeTruthy());
      expect(readReviewComments(reviewKey).submission).toEqual({ requestId, comments: [comment] });
      const operation = {
        requestId,
        method: "areal/turn/start",
        target: { kind: "thread", threadId: "thread" },
      };
      render("A", "completed", [], false, {
        configured: true,
        outcomes: { [requestId]: { operation, accepted: true } },
      });
    } else if (mode === "accepted" || mode === "new context") first.resolve({ turnId: "A" });
    else first.reject(Error("offline"));
    await vi.waitFor(() => expect(localStorage.getItem(draftKey + ":pending")).toBeNull());
    if (mode === "empty") {
      await vi.waitFor(() => expect(input().textContent).toBe("1"));
      expect(tag()?.textContent).toContain("S1");
      expect(review()?.checkVisibility()).toBe(true);
      expect(attachment()?.textContent).toContain("clipboard");
      return;
    }
    if (mode.endsWith("rejected"))
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-delivery="failed"] .composer-queue-copy')?.textContent,
        ).toBe("1"),
      );
    if (newer) {
      if (mode === "new context rejected") expect(input().textContent).toBe("");
      expect(tag()?.textContent).toContain("S2");
      expect(localStorage.getItem(draftKey + ":skills")).toBe(JSON.stringify([nextSkill]));
      if (mode === "new context")
        expect(localStorage.getItem(draftKey + ":plugins")).toBe(JSON.stringify([nextPlugin]));
      expect(readReviewComments(reviewKey).attachedIds).toEqual(["c2"]);
      expect(attachment()?.textContent).toContain("next file");
      return;
    }
    await vi.waitFor(() => expect(send()?.disabled).toBe(false));
    expect(tag()).toBeNull();
    expect(review()).toBeNull();
    expect(attachment()).toBeNull();
    expect(input().textContent).toBe("2");
    if (mode !== "rejected") expect(readReviewComments(reviewKey).comments).toEqual([]);
    action.mockResolvedValueOnce({ queued: true });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][1].text).toBe("2");
    expect(action.mock.calls[1][1].contextParts).toBeUndefined();
    if (mode === "rejected") {
      await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-label="重试 1"]')!);
      await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
      expect(action.mock.calls[2][1]).toMatchObject({
        text: original.text,
        contextParts: original.contextParts,
      });
    }
  },
);

type RecoveryEvent =
  | { kind: "submit"; double: boolean }
  | { kind: "stop" | "edit" | "unknown" | "reload" | "sendNext" }
  | { kind: "snapshot"; request: "stale" | "original" };

test.each([0, 1])("stopped UNKNOWN keeps the next draft across reload, seed %i", async (seed) => {
  const { root, render, action, input, send, stop, draftKey } = mount();
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  const trace: RecoveryEvent[] = [
    { kind: "submit", double: seed === 1 },
    { kind: "stop" },
    { kind: seed ? "unknown" : "edit" },
    { kind: seed ? "edit" : "unknown" },
    { kind: "reload" },
    { kind: "snapshot", request: "stale" },
    { kind: "snapshot", request: "original" },
    { kind: "sendNext" },
  ];
  const writes = () => action.mock.calls.map(([op, params]) => [op, params.text ?? params.turnId]);
  let requestId = "";
  for (const event of trace) {
    switch (event.kind) {
      case "submit":
        render("previous", "completed");
        await userEvent.click(input());
        await userEvent.keyboard("message A");
        if (event.double) await userEvent.dblClick(send());
        else await userEvent.keyboard("{Enter}");
        await vi.waitFor(() => expect(writes()).toEqual([["send", "message A"]]));
        requestId = action.mock.calls[0][1].requestId;
        expect(getPendingMessage(draftKey)?.stopRequested).toBeFalsy();
        break;
      case "stop":
        stop().click();
        await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));
        break;
      case "edit":
        await userEvent.click(input());
        await userEvent.keyboard("draft B");
        await vi.waitFor(() => expect(composerDraftStorage.getItem(draftKey)).toBe("draft B"));
        break;
      case "unknown":
        gate.reject(Object.assign(Error(), { submissionUnknown: true, requestId }));
        await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.status).toBe("unknown"));
        break;
      case "reload":
        flushSync(() => root.render(null));
        updateDraft(draftKey, readOutbox(draftKey)[0].id);
        render("next", "inProgress");
        await vi.waitFor(() => expect(readOutbox(draftKey)[0]?.requestId).toBe(requestId));
        await vi.waitFor(() => expect(input().textContent).toBe("draft B"));
        break;
      case "snapshot": {
        const stale = event.request === "stale";
        const operation = {
          method: "turn/start",
          requestId: stale ? "old" : requestId,
          target: { kind: "thread", threadId: "thread" },
        };
        render("next", "inProgress", [], false, {
          outcomes: {
            [requestId]: {
              operation,
              accepted: true,
              threadId: "thread",
              turnId: stale ? "stale-A" : "A",
            },
          },
        });
        if (stale) {
          // 先让恢复 effect 处理旧快照，再检查它没有结算当前请求。
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(readOutbox(draftKey)[0]?.status).toBe("unknown");
          expect(writes()).toEqual([["send", "message A"]]);
        } else {
          await vi.waitFor(() =>
            expect(writes()).toEqual([
              ["send", "message A"],
              ["stop", "A"],
            ]),
          );
        }
        expect(input().textContent).toBe("draft B");
        break;
      }
      case "sendNext":
        await userEvent.click(send());
        await vi.waitFor(() =>
          expect(writes()).toEqual([
            ["send", "message A"],
            ["stop", "A"],
            ["send", "draft B"],
          ]),
        );
        break;
      default:
        event satisfies never;
    }
  }
});

test("rapid sends keep focus, a stable dock and one action while receipts serialize", async () => {
  const { host, action, render, input, send, stop } = mount();
  render("A");
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(input());
  const dock = host.querySelector<HTMLElement>(".composer-dock")!;
  const surface = host.querySelector<HTMLElement>(".composer-surface")!;
  const height = surface.offsetHeight;
  const dockHeight = dock.offsetHeight;
  const trailing = host.querySelector<HTMLElement>("[data-composer-trailing-actions]")!;
  const trailingWidth = trailing.getBoundingClientRect().width;
  for (const text of ["1", "2", "3"]) {
    await userEvent.keyboard(text);
    await vi.waitFor(() => expect(send()?.disabled).toBe(false));
    // 运行中输入追发只原地切换主动作槽位，不插入相邻次级停止按钮推偏右侧控件。
    expect(host.querySelector('[data-testid="chat-adjacent-stop-button"]')).toBeNull();
    expect(Math.abs(trailing.getBoundingClientRect().width - trailingWidth)).toBeLessThanOrEqual(1);
    if (text === "2") await userEvent.click(send());
    else await userEvent.keyboard("{Enter}");
    expect(input().textContent).toBe("");
    expect(input().isContentEditable).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(host.textContent).not.toContain("发送中");
    expect(surface.offsetHeight - height).toBe(0);
    expect(
      dock.offsetHeight - host.querySelector<HTMLElement>(".composer-queue")!.offsetHeight,
    ).toBe(dockHeight);
    expect(send()).toBeNull();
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

test.each(["", "next"])("unsupported effort preserves the editable draft (%s)", async (next) => {
  const { host, action, render, input, draftKey } = mount();
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  render("A", "completed");
  await userEvent.click(input());
  await userEvent.keyboard("original{Enter}" + next);
  await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
  gate.reject(Object.assign(new Error(), { code: "MODEL_REASONING_EFFORT_UNSUPPORTED" }));
  await vi.waitFor(() => expect(getPendingMessage(draftKey)).toBeUndefined());
  expect(input().textContent).toBe(next || "original");
  expect(host.querySelectorAll('[data-delivery="failed"]')).toHaveLength(next ? 1 : 0);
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
    render("A", status, [], false, {
      queue: pendingQueue(),
      idleQueueSteer: status === "completed",
    });
    expect(host.textContent).not.toMatch(/队列已暂停|继续队列/);
    const running = status === "inProgress";
    action.mockResolvedValueOnce({
      queueRevision: 9,
      queueItemId: "3",
      turnId: running ? "A" : "new",
      itemId: "sent",
    });
    await userEvent.hover(host.querySelectorAll<HTMLElement>(".composer-queue-row")[2]);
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
  for (const trigger of ["/", "+", "@"]) {
    if (trigger === "+")
      await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!);
    else await userEvent.keyboard(trigger);
    await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeTruthy());
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(document.activeElement).toBe(input());
    });
    expect(action).not.toHaveBeenCalled();
    if (trigger !== "+") await userEvent.keyboard("{Backspace}");
  }
  await userEvent.keyboard("{Escape}");
  expect(action).toHaveBeenCalledExactlyOnceWith("stop", expect.objectContaining({ turnId: "A" }));
});

test.each([380, 440, 760])("long model, queue and six controls fit a %ipx pane", async (width) => {
  const { host, render, input } = mount();
  await page.viewport(960, 800);
  host.style.width = width + "px";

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
  if (width <= 440) expect(text.clientWidth).toBeLessThan(text.scrollWidth);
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
  const group = host.querySelector<HTMLElement>(".composer-model-controls")!;
  const gap = (boxes[2].right + group.lastElementChild!.getBoundingClientRect().left) / 2;
  const y = boxes[2].top + boxes[2].height / 2;
  expect(document.elementFromPoint(gap, y)).toBe(group);
  await userEvent.click(toolbar, { position: { x: gap - bounds.left, y: y - bounds.top } });
  expect(document.activeElement).toBe(input());
  const row = rows.querySelectorAll<HTMLElement>(".composer-queue-row")[1];
  const copy = row.querySelector<HTMLElement>(".composer-queue-copy")!;
  expect(row.getBoundingClientRect().right - copy.getBoundingClientRect().right).toBeLessThan(1);
  const actions = row.querySelectorAll<HTMLButtonElement>(".composer-queue-actions button");
  expect(actions).toHaveLength(3);
  for (const button of actions) {
    const box = button.getBoundingClientRect();
    expect(
      document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button"),
    ).toBe(button);
  }
  await userEvent.click(actions[2]);
  await vi.waitFor(() => expect(actions[2].hasAttribute("data-popup-open")).toBe(true));
  await userEvent.keyboard("{Escape}");
  await userEvent.hover(row);
  expect(copy.getBoundingClientRect().right).toBeLessThanOrEqual(
    row.querySelector(".composer-queue-actions")!.getBoundingClientRect().left,
  );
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

test("same-tick send re-entry consumes a draft once during an active send", async () => {
  const { host, action, render, input, send } = mount();
  render("A");
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2");
  const button = send();
  button.click();
  button.click();
  gate.resolve({ queued: true });
  await vi.waitFor(() => expect(host.querySelector(".composer-queue")).toBeNull());
  expect(action.mock.calls.map(([, params]) => params.text)).toEqual(["1", "2"]);
});

test("double click crossing from Send to Stop does not interrupt", async () => {
  const { host, render, input, send, action } = mount();
  render("A");
  await userEvent.click(input());
  await userEvent.keyboard("send");
  const hits = trackClicks(host);
  await userEvent.dblClick(send());
  expect(hits).toEqual(["chat-send-button", "stop"]);
  expect(action.mock.calls.map(([name]) => name)).toEqual(["send"]);
});

test.each(["head", "move", "conflict"])(
  "older idle queues only resume a confirmed head (%s)",
  async (mode) => {
    const { host, render, action } = mount();
    render("A", "completed", [], false, { queue: pendingQueue() });
    if (mode === "conflict") action.mockRejectedValueOnce(Error("changed"));
    else action.mockResolvedValueOnce({ revision: 11 });
    await userEvent.hover(
      host.querySelectorAll<HTMLElement>(".composer-queue-row")[mode === "head" ? 0 : 2],
    );
    await userEvent.click(
      host.querySelectorAll<HTMLButtonElement>('[aria-label^="立即发送 "]')[
        mode === "head" ? 0 : 2
      ],
    );
    expect(
      action.mock.calls.map(([name, p]) => [name, p.operation, p.expectedRevision, p.queueItemIds]),
    ).toEqual([
      ...(mode === "head" ? [] : [["queueEdit", "reorder", 8, ["3", "1", "2"]]]),
      ...(mode === "conflict"
        ? []
        : [["queueEdit", "resume", mode === "head" ? 8 : 11, undefined]]),
    ]);
    expect(host.textContent).not.toMatch(/队列已暂停|继续队列/);
  },
);

test("a real steer receipt unlocks selectors only when its untagged user item projects", async () => {
  const { render, action, input, draftKey, host } = mount();
  const original = { id: "u-old", type: "userMessage" };
  const other = { id: "u-other", type: "userMessage" };
  const options = { configured: true, followUp: "steer" };
  render("A", "inProgress", [], false, { ...options, items: [original] });
  action.mockResolvedValueOnce({ threadId: "thread", turnId: "A", messageId: "u-steer" });
  await userEvent.click(input());
  await userEvent.keyboard("correction{Enter}");
  await vi.waitFor(() =>
    expect(getPendingMessage(draftKey)).toMatchObject({
      steer: true,
      accepted: true,
      turnId: "A",
      messageId: "u-steer",
    }),
  );
  const model = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!;
  render("A", "completed", [], false, { ...options, items: [original, other] });
  expect(model().disabled).toBe(true);
  render("A", "completed", [], false, {
    ...options,
    items: [original, other, { id: "u-steer", type: "userMessage" }],
  });
  expect(model().disabled).toBe(false);
});

test("an idle-degraded steer unlocks only for the new ordinary turn", async () => {
  const { render, action, input, draftKey, host } = mount();
  const options = { configured: true, followUp: "steer" };
  render("A", "inProgress", [], false, options);
  action.mockResolvedValueOnce({ threadId: "thread", turnId: "B" });
  await userEvent.click(input());
  await userEvent.keyboard("correction{Enter}");
  await vi.waitFor(() => expect(getPendingMessage(draftKey)?.accepted).toBe(true));
  expect(action).toHaveBeenCalledWith("steer", expect.objectContaining({ expectedTurnId: "A" }));
  const model = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!;
  const user = { id: "new", type: "userMessage" };
  render("A", "completed", [], false, { ...options, items: [user] });
  expect(model().disabled).toBe(true);
  render("B", "completed", [], false, { ...options, items: [{ ...user, requestId: "other" }] });
  expect(model().disabled).toBe(true);
  render("B", "completed", [], false, { ...options, items: [user] });
  expect(model().disabled).toBe(false);
});

test("failed steer leaves the accepted preview and target for the next steer", async () => {
  const { render, action, input, draftKey } = mount();
  render("A", "completed", [], false, { followUp: "steer" });
  const first = deferredReceipt(),
    second = deferredReceipt();
  action.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2{Enter}3{Enter}");
  first.resolve({ turnId: "live" });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect
    .soft(getPendingMessage(draftKey))
    .toMatchObject({ text: "1", accepted: true, turnId: "live" });
  second.reject(Error("offline"));
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
  expect(action.mock.calls.map(([name, p]) => [name, p.text, p.expectedTurnId])).toEqual([
    ["send", "1", undefined],
    ["steer", "2", "live"],
    ["steer", "3", "live"],
  ]);
  expect(getPendingMessage(draftKey)).toMatchObject({ text: "1", accepted: true, turnId: "live" });
});

test("a staged idle send and subsequent jobs finish in the original thread after leaving", async () => {
  const { render, action, input } = mount();
  const gate = deferredReceipt();
  let dispatch!: () => void;
  let signal: AbortSignal | undefined;
  render("A", "completed", [], false, {
    stageSend: (_p, _t, _id, start, abort) => {
      signal = abort;
      dispatch = () => start([]);
      return () => {};
    },
  });
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2{Enter}3{Enter}");
  render("B", "completed", [], false, { id: "other" });
  await userEvent.click(input());
  await userEvent.keyboard("other");
  expect(signal?.aborted).toBe(false);
  dispatch();
  gate.resolve({ turnId: "live" });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
  expect(action.mock.calls.map(([, p]) => [p.threadId, p.text])).toEqual([
    ["thread", "1"],
    ["thread", "2"],
    ["thread", "3"],
  ]);
  expect(input().textContent).toBe("other");
});

test("a configure rejection blocks waiting sends until an explicit retry", async () => {
  const { render, action, input, host } = mount();
  const gate = deferredReceipt();
  render("A", "completed", [], false, { configured: true });
  action.mockImplementationOnce(() => gate.promise);
  await userEvent.click(
    host.querySelectorAll<HTMLButtonElement>(".composer-model-controls button")[1],
  );
  await vi.waitFor(() =>
    expect(document.querySelector(".composer-effort-menu > button[aria-pressed]")).toBeTruthy(),
  );
  await userEvent.click(
    document.querySelector<HTMLButtonElement>(".composer-effort-menu > button[aria-pressed]")!,
  );
  await vi.waitFor(() => expect(action).toHaveBeenCalledWith("configure", expect.anything()));
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}2{Enter}next");
  gate.reject(Error("configure rejected"));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-delivery="failed"]')).toHaveLength(2));
  expect(action).toHaveBeenCalledOnce();
  await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-label="重试 1"]')!);
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1]).toEqual(["send", expect.objectContaining({ text: "1" })]);
  expect(input().textContent).toBe("next");
});

test("Escape closes an open toolbar popover before it can stop the turn", async () => {
  const { render, action, host } = mount();
  render("A", "inProgress", [], false, { configured: true });
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="context-meter"]')!;
  await userEvent.click(trigger);
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).not.toBe("true"));
  expect(action).not.toHaveBeenCalled();
});

test("an unset library preference can be saved directly and an unknown write survives remount", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const commandId = crypto.randomUUID();
  const action = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(Error("lost"), { code: "SUBMISSION_UNKNOWN", commandId }));
  const render = (id: string, busyEnter?: string) =>
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <GeneralSettings key={id} settings={{ busyEnter }} connected action={action as Action} />
        </ApplicationIntlProvider>,
      ),
    );
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label)!;
  onTestFinished(() => {
    root.unmount();
    host.remove();
    setApplicationPreferences({ followUp: "queue" });
    localStorage.removeItem("areal-gui:settings:busyEnter:pending");
  });
  setApplicationPreferences({ followUp: "steer" });
  render("first");
  await userEvent.click(button("调整方向"));
  await vi.waitFor(() => expect(host.textContent).toContain("上次保存尚未确认"));
  expect(action).toHaveBeenCalledExactlyOnceWith("library", {
    operation: "settings",
    key: "busyEnter",
    value: "steer",
  });
  expect(localStorage.getItem("areal-gui:settings:busyEnter:pending")).toContain(commandId);
  render("second");
  expect(
    button("加入队列").disabled || button("加入队列").getAttribute("aria-disabled") === "true",
  ).toBe(true);
  button("加入队列").click();
  expect(action).toHaveBeenCalledOnce();
  render("second", "steer");
  await vi.waitFor(() => expect(host.textContent).not.toContain("上次保存尚未确认"));
  await userEvent.click(button("加入队列"));
  expect(action).toHaveBeenCalledTimes(2);
});

test("request stack and queue stay in flow and share one edge with the editor", () => {
  const { host, render } = mount();
  render("A", "inProgress", [card("A", "approval"), card("A", "question")], false, {
    configured: true,
    queue: pendingQueue(6),
  });
  const rect = (selector: string) => host.querySelector(selector)!.getBoundingClientRect();
  const shelf = rect(".composer-queue");
  expect(rect(".composer-dock").top).toBeLessThanOrEqual(rect(".areal-composer-request-stack").top);
  expect(rect(".areal-composer-request-stack").bottom).toBeLessThanOrEqual(shelf.top);
  expect(shelf.bottom).toBe(rect(".composer-surface").top);
  expect(shelf.width).toBe(rect(".composer-surface").width);
});

test.each(["failed", "rejected"])(
  "a recovered %s outbox send keeps the next draft and reports the outcome",
  async (mode) => {
    const { render, input, host, draftKey, action } = mount();
    const requestId = crypto.randomUUID();
    const operation = {
      requestId,
      method: "areal/turn/start",
      target: { kind: "thread", threadId: "thread" },
    };
    const notices: string[] = [];
    const handler = (event: Event) => notices.push((event as CustomEvent).detail.message);
    document.addEventListener("areal:toast", handler);
    onTestFinished(() => document.removeEventListener("areal:toast", handler));
    localStorage.setItem(draftKey, "next");
    localStorage.setItem(draftKey + ":pending", requestId);
    localStorage.setItem(draftKey + ":pending-draft-version", "0");
    localStorage.setItem(
      draftKey + ":pending-outbox",
      JSON.stringify({
        requestId,
        id: "job",
        text: "original",
        steer: false,
        context: { comments: [], references: [], skills: [], plugins: [] },
      }),
    );
    localStorage.setItem(
      draftKey + ":pending-outbox:attachments",
      JSON.stringify([{ kind: "pasted-text", text: "pasted" }]),
    );
    render("A", "completed");
    await vi.waitFor(() =>
      expect(host.querySelector('[data-delivery="unknown"]')?.textContent).toContain("待确认"),
    );
    await vi.waitFor(() => expect(input().textContent).toBe("next"));
    expect(action).not.toHaveBeenCalled();
    render("A", "completed", [], false, {
      outcomes: {
        [requestId]: {
          operation,
          message: "detail",
          ...(mode === "failed" ? { status: "failed", accepted: true } : { accepted: false }),
        },
      },
    });
    await vi.waitFor(() =>
      expect(notices.join()).toContain(mode === "failed" ? "这一轮没有完成" : "已保留在待发送列表"),
    );
    expect(localStorage.getItem(draftKey + ":pending")).toBeNull();
    expect(localStorage.getItem(draftKey + ":pending-outbox")).toBeNull();
    if (mode === "rejected") {
      await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-label="重试 original"]')!);
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledExactlyOnceWith(
          "send",
          expect.objectContaining({ text: "original\n\npasted" }),
        ),
      );
    } else expect(host.querySelector(".composer-queue")).toBeNull();
    await vi.waitFor(() => expect(input().textContent).toBe("next"));
  },
);

test("right-cluster model/effort pair hugs content tightly with crisp grouping and zero popover shift", async () => {
  const { host, render } = mount();
  await page.viewport(960, 640);
  host.style.width = "720px";

  render("A", "completed", [], false, { configured: true, modelId: "local-echo" });
  const modelBtn = host.querySelector<HTMLButtonElement>('[data-testid="composer-model-trigger"]')!;
  const effortBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="选择思考强度"]')!;
  const meterBtn = host.querySelector<HTMLButtonElement>('[data-testid="context-meter"]')!;
  const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!;
  const trailing = host.querySelector<HTMLElement>("[data-composer-trailing-actions]")!;

  const m = modelBtn.getBoundingClientRect();
  const e = effortBtn.getBoundingClientRect();
  const c = meterBtn.getBoundingClientRect();
  const s = sendBtn.getBoundingClientRect();
  const t = trailing.getBoundingClientRect();

  // 短模型名与思考强度紧贴为 2px 对间距，与右侧上下文环拉开 8px 组间距，环到主动作保持 6px。
  expect(m.width).toBeLessThan(110);
  expect(Math.abs(e.left - m.right - 2)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(c.left - e.right - 8)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(s.left - c.right - 6)).toBeLessThanOrEqual(0.5);

  // 悬停与打开模型/思考强度弹层期间零布局偏移。
  await userEvent.hover(modelBtn);
  expect(modelBtn.getBoundingClientRect().left).toBe(m.left);
  expect(effortBtn.getBoundingClientRect().left).toBe(e.left);
  await userEvent.click(modelBtn);
  await vi.waitFor(() => expect(modelBtn.hasAttribute("data-popup-open")).toBe(true));
  expect(modelBtn.getBoundingClientRect().left).toBe(m.left);
  expect(effortBtn.getBoundingClientRect().left).toBe(e.left);
  expect(trailing.getBoundingClientRect().width).toBe(t.width);
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(modelBtn.hasAttribute("data-popup-open")).toBe(false));

  await userEvent.hover(effortBtn);
  expect(effortBtn.getBoundingClientRect().left).toBe(e.left);
  await userEvent.click(effortBtn);
  await vi.waitFor(() => expect(effortBtn.hasAttribute("data-popup-open")).toBe(true));
  expect(modelBtn.getBoundingClientRect().left).toBe(m.left);
  expect(effortBtn.getBoundingClientRect().left).toBe(e.left);
  expect(trailing.getBoundingClientRect().width).toBe(t.width);
  await userEvent.keyboard("{Escape}");

  // 桌面宽度下长模型名收敛在 148px 上限内，且不挤垮左侧权限入口。
  render("A", "completed", [], false, {
    configured: true,
    modelId: "claude-sonnet-4-6-20260514-extended-reasoning",
  });
  const longModelBox = modelBtn.getBoundingClientRect();
  expect(longModelBox.width).toBeLessThanOrEqual(148.5);
  const leadingBox = host
    .querySelector<HTMLElement>("[data-composer-leading-content]")!
    .getBoundingClientRect();
  expect(leadingBox.right).toBeLessThan(trailing.getBoundingClientRect().left);
});

test("persistent editor syncs owner initialValue on thread->newDraft switch, never overwrites another thread on late create rejection, and clears on worker footer", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const projectId = crypto.randomUUID();
  const newKey = `areal-gui:draft:${projectId}:new`;
  const threadAKey = `areal-gui:draft:${projectId}:thread-a`;
  localStorage.setItem(newKey + ":model", "test/model");
  const create = deferredReceipt();
  const action = vi.fn(async () => ({}));
  const read = vi.fn(async (name: string) => {
    if (name === "create") return create.promise;
    return { data: [] };
  });
  const makeProject = (thread: Data) => ({
    id: projectId,
    root: "/workspace",
    pending: [],
    profiles: [],
    models: [{ providerId: "test", modelId: "model", available: true, enabled: true }],
    core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
    configurations: {},
    state: { connected: true, threads: { [thread.id]: thread }, queues: {}, interactions: {} },
  });
  type Mode = "draft" | "thread-a" | "thread-b" | "worker";
  function Harness({ mode }: { mode: Mode }) {
    const bridge = usePersistentEditorBridge();
    bridge.beginParentRender();
    const threadA = { id: "thread-a", turns: [{ id: "tA", status: "completed", items: [] }] };
    const threadB = { id: "thread-b", turns: [{ id: "tB", status: "completed", items: [] }] };
    const workerThread = {
      id: "worker-1",
      source: "nativeTaskAgent",
      goalOwner: { threadId: "owner-1" },
      turns: [],
    };
    const activeThread = mode === "thread-b" ? threadB : mode === "worker" ? workerThread : threadA;
    const project = makeProject(activeThread);
    return (
      <ApplicationIntlProvider>
        <div>
          {mode === "draft" ? (
            <DraftComposer
              key={projectId}
              project={project}
              backendReady
              action={action as unknown as Action}
              readAction={read as unknown as Action}
              onOpen={vi.fn()}
              onPanel={vi.fn()}
              persistentEditor={bridge}
            />
          ) : (
            <Composer
              key={`${projectId}:${activeThread.id}`}
              project={project}
              thread={activeThread}
              action={action as unknown as Action}
              readAction={read as unknown as Action}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
              persistentEditor={bridge}
            />
          )}
          <PersistentChatPromptEditor bridge={bridge} />
        </div>
      </ApplicationIntlProvider>
    );
  }
  const show = (mode: Mode) => flushSync(() => root.render(<Harness mode={mode} />));
  const input = () => host.querySelector<HTMLElement>(".lexical-chat-input");

  // 1. Thread A -> New Draft syncs New Draft's stored draft into the reused Lexical node.
  composerDraftStorage.setItem(newKey, "fresh-draft");
  show("thread-a");
  await userEvent.click(input()!);
  await userEvent.keyboard("thread-a-text");
  expect(input()!.textContent).toBe("thread-a-text");
  show("draft");
  await vi.waitFor(() => expect(input()!.textContent).toBe("fresh-draft"));

  // 2. Late create rejection while user switched to Thread B must NOT overwrite Thread B.
  await userEvent.click(input()!);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  show("thread-b");
  await userEvent.click(input()!);
  await userEvent.keyboard("keep-thread-b");
  expect(input()!.textContent).toBe("keep-thread-b");
  create.reject(new Error("create-failed"));
  await vi.waitFor(() => expect(composerDraftStorage.getItem(newKey)).toBe("fresh-draft"));
  expect(input()!.textContent).toBe("keep-thread-b");
  expect(composerDraftStorage.getItem(threadAKey)).toBe("thread-a-text");

  // 3. Switching to nativeTaskAgent+goalOwner clears PersistentEditorBridge immediately.
  show("worker");
  expect(host.querySelector(".lexical-chat-input")).toBeNull();
  expect(host.querySelector("form")).toBeNull();
  expect(host.textContent).toContain("返回原运行");
});

test("creation-phase follow-ups enforce strict FIFO, isolate first-turn attachments, settle on create rejection, and support queue controls + Esc stop", async () => {
  const { host, action, input, newKey, open, create, first, read, skill } = mountNewChat();
  const secondCreate = deferredReceipt();
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "create") {
      return read.mock.calls.filter(([n]) => n === "create").length === 1
        ? create.promise
        : secondCreate.promise;
    }
    if (params.operation === "skill") return { dataBase64: btoa("instructions"), eof: true };
    return { data: [], defaultSelection: [skill] };
  });
  attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "first-file" }]);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  // 首发附件已立即清空，追发 2 不会误复制首发附件。
  expect(host.querySelector('[data-testid="composer-attachment"]')).toBeNull();
  // 给追发 2 附加自己的附件并入队，随后输入纯文本追发 3：必须严格维持 1, 2, 3（3 不得管线化超车）。
  attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "second-file" }]);
  window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: newKey }));
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="composer-attachment"]')).toBeTruthy(),
  );
  await userEvent.keyboard("2{Enter}");
  await userEvent.keyboard("3{Enter}");
  expect(action).not.toHaveBeenCalled();
  expect(
    [...host.querySelectorAll(".composer-queue-copy")].map((node) => node.textContent),
  ).toEqual(["2", "3"]);
  // 编辑等待中的排队行时，输入区里正在编写的新草稿必须被安全暂存，提交完编辑行后无损恢复。
  await userEvent.keyboard("unsent-draft");
  expect(input().textContent).toBe("unsent-draft");
  const edit3 = host.querySelector<HTMLButtonElement>('[aria-label="编辑 3"]')!;
  expect(edit3).toBeTruthy();
  await userEvent.click(edit3);
  await vi.waitFor(() => expect(input().textContent).toBe("3"));
  await vi.waitFor(() => expect(document.activeElement).toBe(input()));
  await userEvent.keyboard("{End}-edited{Enter}");
  await vi.waitFor(() => expect(input().textContent).toBe("unsent-draft"));
  expect(
    [...host.querySelectorAll(".composer-queue-copy")].map((node) => node.textContent),
  ).toEqual(["2", "3-edited"]);
  // 清空临时草稿后删除 3-edited。
  await userEvent.clear(input());
  const delete3 = host.querySelector<HTMLButtonElement>('[aria-label="删除 3-edited"]')!;
  expect(delete3).toBeTruthy();
  await userEvent.click(delete3);
  expect(
    [...host.querySelectorAll(".composer-queue-copy")].map((node) => node.textContent),
  ).toEqual(["2"]);

  // 建会拒绝时，依赖该次建会的 waiting 追发被结算为 failed，绝不泄漏进下一次新建会话。
  create.reject(new Error("create-rejected"));
  await vi.waitFor(() =>
    expect(host.querySelector('[data-delivery="failed"] .composer-queue-copy')?.textContent).toBe(
      "2",
    ),
  );
  // 删除旧失败行后，发起新一次建会（仍携带首次失败后恢复的 pasted-text 走 2-step）并按 Esc 取消，不应打开或派发首轮。
  await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-label="删除 2"]')!);
  await userEvent.click(input());
  await userEvent.keyboard("retry-create{Enter}");
  await vi.waitFor(() =>
    expect(read.mock.calls.filter(([name]) => name === "create")).toHaveLength(2),
  );
  await userEvent.keyboard("{Escape}");
  secondCreate.resolve({ threadId: "aborted-thread" });
  await vi.waitFor(() => expect(action).not.toHaveBeenCalled());
  first.resolve({ turnId: "unused" });
});

test("pipelined follow-up UNKNOWN reconciles via real saved operation while 1-RTT create avoids duplicate send-1", async () => {
  const { host, action, input, newKey, render, open, create, read } = mountNewChat();
  const pipelinedFollow = deferredReceipt();
  action
    .mockReset()
    .mockImplementationOnce(() => pipelinedFollow.promise)
    .mockResolvedValueOnce({ queued: true });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createReq = read.mock.calls.find(([name]) => name === "create")?.[1] as Data;
  expect(createReq.firstMessage).toEqual({ text: "1" });
  await userEvent.keyboard("2{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  expect(action.mock.calls[0]).toEqual([
    "send",
    expect.objectContaining({ creationCommandId: createReq.requestId, text: "2" }),
  ]);
  const followReqId = action.mock.calls[0][1].requestId as string;
  // 1-RTT 首发已持久化在 :pending-create-request，管线追发 2 持久化在 :pending-pipelined。
  expect(JSON.parse(localStorage.getItem(newKey + ":pending-create-request")!)).toMatchObject({
    requestId: createReq.requestId,
    firstMessage: { text: "1" },
  });
  expect(listPipelinedPendingDrafts(newKey).map((item) => item.requestId)).toEqual([followReqId]);
  create.resolve({ threadId: "thread", commandId: createReq.requestId, turnId: "A" });
  // 2 仍在途时入队 3，随后 2 转为 UNKNOWN（带真实 project 目标的 turn/start operation）：
  // 3 必须被阻挡，直到 2 通过 commandOutcome 形状的 thread 目标回执结算后自动出队。
  await vi.waitFor(() => expect(input()).toBeTruthy());
  await userEvent.click(input());
  await userEvent.keyboard("3{Enter}");
  expect(action).toHaveBeenCalledTimes(1);
  pipelinedFollow.reject(
    Object.assign(new Error("network lost"), {
      submissionUnknown: true,
      requestId: followReqId,
      outcome: {
        kind: "unconfirmed",
        operation: {
          method: "turn/start",
          requestId: followReqId,
          target: { kind: "project" },
        },
      },
    }),
  );
  await vi.waitFor(() => expect(host.querySelector('[data-delivery="unknown"]')).toBeTruthy());
  expect(action).toHaveBeenCalledTimes(1);
  render("A", "completed", [], false, {
    configured: true,
    outcomes: {
      [followReqId]: {
        admissionState: "accepted",
        accepted: true,
        status: "completed",
        threadId: "thread",
        turnId: "A",
        operation: {
          requestId: followReqId,
          method: "turn/start",
          target: { kind: "thread", threadId: "thread" },
        },
      },
    },
  });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1][1].text).toBe("3");
});

test("post-dispatch Stop during creation pauses queue, interrupts active turn, preserves recovery identity, and never restores dispatched text", async () => {
  const { host, projectId, action, input, newKey, open, create, read } = mountNewChat();
  const pipelinedFollow = deferredReceipt();
  action.mockReset().mockImplementation(async (name: string) => {
    if (name === "send") return pipelinedFollow.promise;
    return {};
  });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first-dispatched{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createReq = read.mock.calls.find(([name]) => name === "create")?.[1] as Data;
  expect(createReq.firstMessage).toEqual({ text: "first-dispatched" });
  await userEvent.keyboard("second-dispatched{Enter}");
  await vi.waitFor(() => expect(action.mock.calls.filter(([n]) => n === "send")).toHaveLength(1));
  const followReqId = action.mock.calls[0][1].requestId as string;

  // 在 1-RTT 建会与追发 2 已派发给 Host 后按 Esc 触发 Stop：保留在途恢复身份并记录停止意图。
  await userEvent.keyboard("{Escape}");
  expect(listPipelinedPendingDrafts(newKey).map((item) => item.requestId)).toContain(followReqId);
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createReq.requestId);

  // 1-RTT 建会落定后，必须触发真实队列暂停与轮次中断，且绝不把已派发文本回填进草稿输入区。
  create.resolve({
    threadId: "created-stop-thread",
    commandId: createReq.requestId,
    turnId: "turn-dispatched-1",
  });
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "queueEdit",
      expect.objectContaining({
        projectId,
        threadId: "created-stop-thread",
        operation: "pause",
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "stop",
      expect.objectContaining({
        projectId,
        threadId: "created-stop-thread",
        turnId: "turn-dispatched-1",
      }),
    ),
  );
  // 已派发的 followUp 若随后 UNKNOWN，其恢复身份保留在目标线程上而非被删。
  const targetKey = `areal-gui:draft:${projectId}:created-stop-thread`;
  pipelinedFollow.reject(
    Object.assign(new Error("lost"), {
      submissionUnknown: true,
      requestId: followReqId,
      outcome: {
        kind: "unconfirmed",
        operation: { method: "turn/start", requestId: followReqId, target: { kind: "project" } },
      },
    }),
  );
  await vi.waitFor(() =>
    expect(listPipelinedPendingDrafts(targetKey).map((item) => item.requestId)).toContain(
      followReqId,
    ),
  );
  expect(composerDraftStorage.getItem(newKey)).toBeNull();
  expect(host.querySelector(".lexical-chat-input")?.textContent ?? "").not.toContain(
    "first-dispatched",
  );
});

test("Stop after transfer interrupts the 1-RTT turn and fails waiting drafts while opening is pending", async () => {
  const opening = deferredReceipt();
  const { projectId, action, input, newKey, open, create, read } = mountNewChat(opening.promise);
  const follow = deferredReceipt();
  action.mockReset().mockImplementation(async (name: string) => {
    if (name === "send") return follow.promise;
    return {};
  });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  await userEvent.keyboard("second{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  const [second] = readOutbox(newKey);
  enqueueDraft(newKey, {
    ...second,
    id: "third",
    text: "third",
    requestId: undefined,
    status: "waiting",
  });
  const threadId = "stop-after-transfer";
  const targetKey = `areal-gui:draft:${projectId}:${threadId}`;
  create.resolve({ threadId, turnId: "first-turn" });
  await vi.waitFor(() => expect(listPipelinedPendingDrafts(targetKey)).toHaveLength(1));
  expect(listPipelinedPendingDrafts(newKey)).toEqual([]);
  expect(readOutbox(targetKey).find((row) => row.id === "third")?.status).toBe("waiting");

  await userEvent.keyboard("{Escape}");
  expect(action).toHaveBeenCalledWith(
    "queueEdit",
    expect.objectContaining({ threadId, operation: "pause" }),
  );
  expect(action).toHaveBeenCalledWith(
    "stop",
    expect.objectContaining({ threadId, turnId: "first-turn" }),
  );
  expect(readOutbox(targetKey).find((row) => row.id === "third")?.status).toBe("failed");
  follow.resolve({ queued: true, queueItemId: "second-item" });
  opening.resolve({});
});

test("pinned expectedTurnId degrades steer to queue across T1->T2 and keeps local queued row until server projects queueItemId", async () => {
  const { host, render, action, input } = mount();
  render("T1", "inProgress", [], false, { followUp: "steer" });
  const firstGate = deferredReceipt();
  action
    .mockImplementationOnce(() => firstGate.promise)
    .mockResolvedValueOnce({ queued: true, queueItemId: "q-server-2" });
  await userEvent.click(input());
  await userEvent.keyboard("m1{Enter}m2{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  expect(action.mock.calls[0]).toEqual([
    "steer",
    expect.objectContaining({ text: "m1", expectedTurnId: "T1" }),
  ]);
  // 在 m2 等待期间轮次由 T1 切换为 T2：m2 锁定了 T1，不得误 steer T2，应降级为 send(enqueue=true)。
  render("T2", "inProgress", [], false, { followUp: "steer" });
  firstGate.resolve({ turnId: "T1" });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1]).toEqual([
    "send",
    expect.objectContaining({ text: "m2", enqueue: true }),
  ]);
  // 服务端尚未投影 q-server-2 时，本地排队行必须保持可见。
  expect(host.querySelector('[data-delivery="queued"] .composer-queue-copy')?.textContent).toBe(
    "m2",
  );
  render("T2", "inProgress", [], false, {
    followUp: "steer",
    queue: {
      revision: 2,
      paused: false,
      items: [{ id: "q-server-2", status: "pending", input: [{ type: "text", text: "m2" }] }],
    },
  });
  await vi.waitFor(() => expect(host.querySelector('[data-delivery="queued"]')).toBeNull());
  expect(host.querySelector('[data-queue-id="q-server-2"] .composer-queue-copy')?.textContent).toBe(
    "m2",
  );
});

test("server queue push arriving before send receipt folds duplicate active outbox row without hiding repeated identical sends", async () => {
  const { host, draftKey, render, action, input } = mount();
  const initialQueue = {
    revision: 1,
    paused: false,
    items: [{ id: "q-1", status: "pending", input: [{ type: "text", text: "QUEUE_FIRST" }] }],
  };
  render("T1", "inProgress", [], false, { followUp: "queue", queue: initialQueue });
  const sendGate = deferredReceipt();
  action.mockImplementationOnce(() => sendGate.promise);

  await userEvent.click(input());
  await userEvent.keyboard("QUEUE_SECOND{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  expect(host.querySelectorAll(".composer-queue-row")).toHaveLength(2);
  expect(host.querySelector('[data-delivery="active"] .composer-queue-copy')?.textContent).toBe(
    "QUEUE_SECOND",
  );

  // Host state push delivers the new server-confirmed row before the send RPC receipt resolves.
  const secondQueue = {
    revision: 2,
    paused: false,
    items: [
      ...initialQueue.items,
      { id: "q-2", status: "pending", input: [{ type: "text", text: "QUEUE_SECOND" }] },
    ],
  };
  render("T1", "inProgress", [], false, { followUp: "queue", queue: secondQueue });
  expect(host.querySelectorAll(".composer-queue-row")).toHaveLength(2);
  expect(host.querySelector('[data-queue-id="q-2"] .composer-queue-copy')?.textContent).toBe(
    "QUEUE_SECOND",
  );
  expect(host.querySelector('[data-delivery="active"]')).toBeNull();
  // Display-layer folding must not clear the in-flight outbox entry before receipt settles.
  expect(readOutbox(draftKey)[0]?.status).toBe("active");

  sendGate.resolve({ queued: true, queueItemId: "q-2" });
  await vi.waitFor(() => expect(readOutbox(draftKey)).toHaveLength(0));
  expect(host.querySelectorAll(".composer-queue-row")).toHaveLength(2);

  // Sending identical text again must keep the new active row visible until a brand-new server ID arrives.
  const repeatGate = deferredReceipt();
  action.mockImplementationOnce(() => repeatGate.promise);
  await userEvent.click(input());
  await userEvent.keyboard("QUEUE_SECOND{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(host.querySelectorAll(".composer-queue-row")).toHaveLength(3);
  expect(host.querySelector('[data-delivery="active"] .composer-queue-copy')?.textContent).toBe(
    "QUEUE_SECOND",
  );

  render("T1", "inProgress", [], false, {
    followUp: "queue",
    queue: {
      revision: 3,
      paused: false,
      items: [
        ...secondQueue.items,
        { id: "q-3", status: "pending", input: [{ type: "text", text: "QUEUE_SECOND" }] },
      ],
    },
  });
  expect(host.querySelectorAll(".composer-queue-row")).toHaveLength(3);
  expect(host.querySelector('[data-delivery="active"]')).toBeNull();
  repeatGate.resolve({ queued: true, queueItemId: "q-3" });
  await vi.waitFor(() => expect(readOutbox(draftKey)).toHaveLength(0));
});

test("ArrowUp prefers newest local waiting outbox item over older server queue and restores full snapshot", async () => {
  const { host, projectId, draftKey, render, action, input } = mount();
  const gate = deferredReceipt();
  action.mockImplementationOnce(() => gate.promise);
  render("A", "inProgress", [], false, {
    queue: {
      revision: 3,
      paused: false,
      items: [{ id: "srv-1", status: "pending", input: [{ type: "text", text: "older-server" }] }],
    },
  });
  await userEvent.click(input());
  await userEvent.keyboard("in-flight{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  // 为第二条本地 waiting 消息附上附件、Skill 与评论，再送入本地 outbox。
  const skill = {
    id: "sk-recall",
    name: "RecallSkill",
    revision: "1",
    source: "test",
    description: "",
  };
  const comment = {
    id: "cm-recall",
    path: "a.ts",
    root: "/workspace",
    scope: "task",
    ref: "",
    token: "v1",
    head: "h",
    base: "b",
    side: "additions" as const,
    start: 1,
    end: 1,
    snippet: "x",
    body: "recall comment",
  };
  localStorage.setItem(draftKey + ":skills", JSON.stringify([skill]));
  writeReviewComments(reviewCommentKey(projectId, "thread"), {
    comments: [comment],
    attachedIds: [comment.id],
  });
  window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: draftKey }));
  const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(fileInput, new File(["hello"], "recalled.txt", { type: "text/plain" }));
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="composer-attachment"]')?.textContent).toContain(
      "recalled.txt",
    ),
  );
  await userEvent.click(input());
  await userEvent.keyboard("newer-local{Enter}");
  expect(input().textContent).toBe("");
  // 空编辑器按 ArrowUp：必须先召回较新的本地 waiting 行，而非较早的服务端队列行，并恢复完整快照。
  await userEvent.keyboard("{ArrowUp}");
  await vi.waitFor(() => expect(input().textContent).toBe("newer-local"));
  expect(host.querySelector(".composer-skill-tag")?.textContent).toContain("RecallSkill");
  expect(host.querySelector('[data-testid="composer-attachment"]')?.textContent).toContain(
    "recalled.txt",
  );
  expect(readReviewComments(reviewCommentKey(projectId, "thread")).attachedIds).toEqual([
    "cm-recall",
  ]);
  gate.resolve({ queued: true });
});

test("compacting keeps composer submittable and degrades cleanly to Queue even when steer is preferred", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const projectId = crypto.randomUUID();
  const action = vi.fn(async () => ({ queued: true }));
  const readAction = vi.fn(async () => ({ data: [] }));
  const thread = {
    id: "thread",
    turns: [
      {
        id: "compact-turn",
        status: "inProgress",
        trace: { activities: [{ kind: "compaction", status: "running" }] },
        items: [],
      },
    ],
  };
  const project = {
    id: projectId,
    models: [],
    pending: [],
    configurations: {},
    core: { features: { ordinaryTurnSubmit: true, permissionPresets: true } },
    state: {
      connected: true,
      queues: {},
      threads: { thread },
      interactions: { thread: { data: [] } },
    },
  };
  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <FollowUpContext.Provider value="steer">
          <Composer
            project={project}
            thread={thread}
            action={action as unknown as Action}
            readAction={readAction as unknown as Action}
            onPanel={vi.fn()}
            onNew={vi.fn()}
            executionBlocked={false}
          />
        </FollowUpContext.Provider>
      </ApplicationIntlProvider>,
    ),
  );
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const input = host.querySelector<HTMLElement>(".lexical-chat-input")!;
  await userEvent.click(input);
  await userEvent.keyboard("during-compaction");
  const send = host.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!;
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  expect(action).toHaveBeenCalledWith(
    "send",
    expect.objectContaining({ text: "during-compaction", enqueue: true }),
  );
});

test("late goalCreate completion on unmounted Thread A never clears active Thread B shared editor draft", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const projectId = crypto.randomUUID();
  const threadAKey = `areal-gui:draft:${projectId}:thread-a`;
  const threadBKey = `areal-gui:draft:${projectId}:thread-b`;
  composerDraftStorage.setItem(`${threadAKey}:goal`, "true");
  const goalDeferred = deferredReceipt();
  const action = vi.fn(async (name: string) => {
    if (name === "manage") return goalDeferred.promise;
    return {};
  });
  const readAction = vi.fn(async () => ({ data: [] }));
  const makeProject = (thread: Data) => ({
    id: projectId,
    root: "/workspace",
    pending: [],
    profiles: [],
    models: [{ providerId: "test", modelId: "model", available: true, enabled: true }],
    core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
    configurations: {},
    state: { connected: true, threads: { [thread.id]: thread }, queues: {}, interactions: {} },
  });
  function Harness({ threadId }: { threadId: "thread-a" | "thread-b" }) {
    const bridge = usePersistentEditorBridge();
    bridge.beginParentRender();
    const thread = {
      id: threadId,
      turns: [{ id: `t-${threadId}`, status: "completed", items: [] }],
      goals: { revision: 0, goal: null },
    };
    return (
      <ApplicationIntlProvider>
        <div>
          <Composer
            key={`${projectId}:${threadId}`}
            project={makeProject(thread)}
            thread={thread}
            action={action as unknown as Action}
            readAction={readAction as unknown as Action}
            onPanel={vi.fn()}
            onNew={vi.fn()}
            executionBlocked={false}
            persistentEditor={bridge}
          />
          <PersistentChatPromptEditor bridge={bridge} />
        </div>
      </ApplicationIntlProvider>
    );
  }
  const show = (threadId: "thread-a" | "thread-b") =>
    flushSync(() => root.render(<Harness threadId={threadId} />));
  const input = () => host.querySelector<HTMLElement>(".lexical-chat-input")!;

  show("thread-a");
  await userEvent.click(input());
  await userEvent.keyboard("goal-a-objective{Enter}");
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "manage",
      expect.objectContaining({ threadId: "thread-a", operation: "goalCreate" }),
    ),
  );
  // 切到线程 B 并输入新草稿；随后线程 A 的 goalCreate 迟到成功，绝不能清空线程 B 的共享输入区。
  show("thread-b");
  await userEvent.click(input());
  await userEvent.keyboard("keep-thread-b-draft");
  expect(input().textContent).toBe("keep-thread-b-draft");
  goalDeferred.resolve({ revision: 1, goal: { id: "g-1" } });
  await vi.waitFor(() => expect(composerDraftStorage.getItem(threadAKey)).toBeNull());
  expect(input().textContent).toBe("keep-thread-b-draft");
  expect(composerDraftStorage.getItem(threadBKey)).toBe("keep-thread-b-draft");
});

function holdSnapshotMove() {
  let releaseTx!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseTx = resolve;
  });
  const origTransaction = IDBDatabase.prototype.transaction;
  const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase["transaction"]>
  ) {
    const tx = origTransaction.apply(this, args);
    const origSetter = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete")?.set;
    Object.defineProperty(tx, "oncomplete", {
      configurable: true,
      set(fn: ((ev: Event) => unknown) | null) {
        origSetter?.call(tx, (ev: Event) => {
          void held.then(() => fn?.call(tx, ev));
        });
      },
    });
    return tx;
  });
  const release = () => {
    txSpy.mockRestore();
    releaseTx();
  };
  onTestFinished(release);
  return { release, entered: () => vi.waitFor(() => expect(txSpy).toHaveBeenCalled()) };
}

test.each(["accepted", "failed", "manual failure"])(
  "reloaded creation preserves both undispatched drafts on %s",
  async (mode) => {
    const { newKey, draftKey, projectId, open, input, action, read } = mountNewChat();
    const requestId = crypto.randomUUID();
    const nextKey = newKey + ":next:" + requestId;
    localStorage.setItem(
      newKey + ":pending-create-request",
      JSON.stringify({ requestId, projectId }),
    );
    composerDraftStorage.setItem(newKey, "sent-1");
    composerDraftStorage.setItem(nextKey, "unsent-2");
    const accepted = mode === "accepted";
    const outcomes = {
      [requestId]: {
        accepted,
        status: accepted ? "completed" : "failed",
        threadId: accepted ? "thread" : undefined,
        operation: {
          requestId,
          method: "areal/thread/start",
          target: accepted ? { kind: "thread", threadId: "thread" } : { kind: "project" },
        },
      },
    };
    if (mode === "manual failure") {
      read.mockImplementation(async (name) => (name === "reconcile" ? { outcomes } : { data: [] }));
      open({}, false);
      await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
      expect(read).toHaveBeenCalledWith("reconcile", { requestId, projectId });
    } else open(outcomes);
    await vi.waitFor(() =>
      expect(localStorage.getItem(newKey + ":pending-create-request")).toBeNull(),
    );
    expect(composerDraftStorage.getItem(accepted ? draftKey : newKey)).toBe("sent-1\n\nunsent-2");
    expect(composerDraftStorage.getItem(nextKey)).toBeNull();
    expect(input().textContent).toContain("sent-1");
    expect(input().textContent).toContain("unsent-2");
    expect(action).not.toHaveBeenCalled();
  },
);

test("reloaded creation stages only the next draft after both receipts settle", async () => {
  const { newKey, draftKey, open, render, input, action } = mountNewChat();
  const creation = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const nextKey = newKey + ":next:" + creation;
  localStorage.setItem(newKey + ":pending-create-request", JSON.stringify({ requestId: creation }));
  composerDraftStorage.setItem(newKey, "sent-1");
  composerDraftStorage.setItem(nextKey, "unsent-3");
  savePipelinedPendingDraft(newKey, requestId, {
    id: creation,
    creationCommandId: creation,
    text: "sent-1",
    files: [],
    status: "unknown",
    steer: false,
    context: { skills: [], plugins: [], references: [], comments: [] },
  });
  open({
    [creation]: {
      accepted: true,
      status: "completed",
      threadId: "thread",
      operation: {
        requestId: creation,
        method: "areal/thread/start",
        target: { kind: "thread", threadId: "thread" },
      },
    },
  });
  await vi.waitFor(() => expect(listPipelinedPendingDrafts(draftKey)).toHaveLength(1));
  render("A", "completed", [], false, {
    configured: true,
    outcomes: {
      [requestId]: acceptedFirstTurn(requestId),
    },
  });
  await vi.waitFor(() => expect(listPipelinedPendingDrafts(draftKey)).toHaveLength(0));
  expect(composerDraftStorage.getItem(draftKey)).toBe("unsent-3");
  expect(input().textContent).toBe("unsent-3");
  expect(composerDraftStorage.getItem(nextKey)).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

function acceptedFirstTurn(requestId: string) {
  return {
    accepted: true,
    admissionState: "accepted",
    status: "completed",
    threadId: "thread",
    turnId: "A",
    operation: { requestId, method: "turn/start", target: { kind: "thread", threadId: "thread" } },
  };
}

test("Stop during snapshot handoff cancels an undispatched 2-step first send", async () => {
  const { action, newKey, input, open, read, create } = mountNewChat();
  await pinSnapShot(crypto.randomUUID(), newKey);
  attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "attached" }]);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  await userEvent.keyboard("unsent-3");
  const { release, entered } = holdSnapshotMove();
  create.resolve({ threadId: "thread" });
  await entered();
  await userEvent.keyboard("{Escape}");
  release();
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create-request")).toBeNull(),
  );
  await vi.waitFor(() => expect(getPendingMessage(newKey)).toBeUndefined());
  expect(action).not.toHaveBeenCalled();
  expect(input().textContent).toContain("sent-1");
  expect(input().textContent).toContain("unsent-3");
});

test("Stop during goal snapshot handoff preserves the draft without creating a goal", async () => {
  const { action, newKey, draftKey, input, open, read, create, first } = mountNewChat();
  localStorage.setItem(newKey + ":goal", "true");
  await pinSnapShot(crypto.randomUUID(), newKey);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("objective{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const { release, entered } = holdSnapshotMove();
  create.resolve({ threadId: "thread" });
  await entered();
  await userEvent.keyboard("{Escape}");
  release();
  first.resolve({ revision: 0 });
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create-request")).toBeNull(),
  );
  expect(action).not.toHaveBeenCalled();
  expect(composerDraftStorage.getItem(draftKey)).toBeNull();
  expect(input().textContent).toBe("objective");
});

test("removing an attachment during snapshot handoff does not restore it in the new thread", async () => {
  const { host, action, newKey, draftKey, input, open, read, create } = mountNewChat();
  await pinSnapShot(crypto.randomUUID(), newKey);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  await userEvent.upload(
    host.querySelector<HTMLInputElement>('input[type="file"]')!,
    new File(["x"], "remove.txt", { type: "text/plain" }),
  );
  await vi.waitFor(() => expect(attachmentDrafts.get(newKey)).toHaveLength(1));
  const { release, entered } = holdSnapshotMove();
  create.resolve({ threadId: "thread", turnId: "A" });
  await entered();
  await page.getByRole("button", { name: "移除附件 remove.txt" }).click();
  await vi.waitFor(() => expect(attachmentDrafts.get(newKey)).toHaveLength(0));
  release();
  await vi.waitFor(() => expect(getPendingMessage(draftKey)?.turnId).toBe("A"));
  expect(action).not.toHaveBeenCalled();
  expect(attachmentDrafts.get(draftKey) ?? []).toHaveLength(0);
  expect(host.querySelector('[data-testid="composer-attachment"]')).toBeNull();
});

test("reloading a stopped UNKNOWN 1-RTT creation interrupts only its accepted turn and keeps unsent next draft", async () => {
  const { action, input, open, read, create, draftKey, newKey, root } = mountNewChat();
  action.mockReset().mockResolvedValue({ queued: true, queueItemId: "q2" });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createCall = read.mock.calls.find(([n]) => n === "create");
  expect(createCall).toBeDefined();
  const createRequestId = (createCall![1] as Data).requestId as string;
  await userEvent.keyboard("sent-2{Enter}unsent-3");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  await userEvent.keyboard("{Escape}");
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );
  flushSync(() => root.render(null));
  open({
    [createRequestId]: {
      accepted: true,
      admissionState: "accepted",
      status: "completed",
      threadId: "thread",
      turnId: "A",
      operation: {
        requestId: createRequestId,
        method: "areal/thread/start",
        target: { kind: "thread", threadId: "thread" },
      },
    },
  });
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "stop",
      expect.objectContaining({ threadId: "thread", turnId: "A" }),
    ),
  );
  expect(action).toHaveBeenCalledWith(
    "queueEdit",
    expect.objectContaining({ threadId: "thread", operation: "pause" }),
  );
  expect(action.mock.calls.filter(([name]) => name === "stop")).toHaveLength(1);
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create-stop")).toBeNull());
  expect(composerDraftStorage.getItem(draftKey)).toBe("unsent-3");
  expect(input().textContent).toBe("unsent-3");
});

test("creation Stop interrupts only the original turn after command.read resolves UNKNOWN 1-RTT creation and keeps unsent text", async () => {
  const { action, input, open, read, create, draftKey, newKey } = mountNewChat();
  action.mockReset().mockResolvedValue({ queued: true, queueItemId: "q2" });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createCall = read.mock.calls.find(([n]) => n === "create");
  expect(createCall).toBeDefined();
  const createRequestId = (createCall![1] as Data).requestId as string;
  await userEvent.keyboard("sent-2{Enter}unsent-3");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  await userEvent.keyboard("{Escape}");
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );
  read.mockImplementation(async (name, params) => {
    if (name === "reconcile" && params.requestId === createRequestId) {
      return {
        outcomes: {
          [createRequestId]: {
            accepted: true,
            admissionState: "accepted",
            status: "completed",
            threadId: "thread",
            turnId: "A",
            operation: {
              requestId: createRequestId,
              method: "areal/thread/start",
              target: { kind: "thread", threadId: "thread" },
            },
          },
        },
      };
    }
    if (name === "workspace" && params.operation === "worktreeRead") {
      return { state: "missing" };
    }
    return { data: [] };
  });
  await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "queueEdit",
      expect.objectContaining({ threadId: "thread", operation: "pause" }),
    ),
  );
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "stop",
      expect.objectContaining({ threadId: "thread", turnId: "A" }),
    ),
  );
  expect.soft(action.mock.calls.filter(([name]) => name === "stop")).toHaveLength(1);
  expect.soft(composerDraftStorage.getItem(draftKey)).toBe("unsent-3");
  expect(input().textContent).toBe("unsent-3");
});

test("editing a waiting row during snapshot handoff keeps its latest text and the stashed draft", async () => {
  const { host, newKey, draftKey, input, open, read, create, first, action } = mountNewChat();
  await pinSnapShot(crypto.randomUUID(), newKey);
  attachmentDrafts.set(newKey, [{ kind: "pasted-text", text: "first-file" }]);
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  await userEvent.keyboard("edit-2{Enter}unsent-3");
  await userEvent.click(host.querySelector<HTMLButtonElement>('[aria-label="编辑 edit-2"]')!);
  await vi.waitFor(() => expect(input().textContent).toBe("edit-2"));
  const { release, entered } = holdSnapshotMove();
  create.resolve({ threadId: "thread" });
  await entered();
  await userEvent.keyboard("{End}-more");
  release();
  first.resolve({ turnId: "A" });
  await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
  expect(composerDraftStorage.getItem(draftKey)).toBe("edit-2-more\n\nunsent-3");
  expect(input().textContent).toContain("edit-2-more");
  expect(input().textContent).toContain("unsent-3");
});

test("IndexedDB snapshot move await preserves edits typed during await and never resurrects submitted follow-up text", async () => {
  // 场景 A：await moveSnapShotDraft 期间继续输入，手打内容必须保留在目标线程草稿中，绝不被旧快照覆盖。
  {
    const { projectId, input, newKey, open, create, read } = mountNewChat();
    const snapId = crypto.randomUUID();
    await pinSnapShot(snapId, newKey);
    open();
    await userEvent.click(input());
    await userEvent.keyboard("turn-1{Enter}");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
    await userEvent.keyboard("typed-before");

    const { release, entered } = holdSnapshotMove();

    create.resolve({ threadId: "idb-race-thread", turnId: "T1" });
    await entered();
    await userEvent.keyboard("-during-idb");
    release();
    const targetKey = `areal-gui:draft:${projectId}:idb-race-thread`;
    await vi.waitFor(() =>
      expect(composerDraftStorage.getItem(targetKey)).toBe("typed-before-during-idb"),
    );
  }

  // 场景 B：await moveSnapShotDraft 期间直接回车追发，已提交文本绝不能被复活回填为目标线程草稿。
  {
    const { projectId, input, newKey, open, create, read, action } = mountNewChat();
    action.mockReset().mockResolvedValue({ queued: true, queueItemId: "q2" });
    const snapId = crypto.randomUUID();
    await pinSnapShot(snapId, newKey);
    open();
    await userEvent.click(input());
    await userEvent.keyboard("turn-1{Enter}");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
    await userEvent.keyboard("follow-submitted-during-idb");

    const { release, entered } = holdSnapshotMove();

    create.resolve({ threadId: "idb-submit-race-thread", turnId: "T1" });
    await entered();
    await userEvent.keyboard("{Enter}");
    release();
    const targetKey = `areal-gui:draft:${projectId}:idb-submit-race-thread`;
    await vi.waitFor(() => expect(getPendingMessage(targetKey)?.turnId).toBe("T1"));
    expect(composerDraftStorage.getItem(targetKey)).toBeNull();
  }
});

test("submitted screenshot snapshot is consumed atomically and never reattaches to next draft on handoff", async () => {
  const { projectId, host, action, input, newKey, open, create, first, read } = mountNewChat();
  read.mockImplementation(async (name: string) => {
    if (name === "create") return create.promise;
    if (name === "open") return { projects: [{ id: projectId }] };
    return { data: [] };
  });
  action.mockReset().mockImplementation(async (name: string) => {
    if (name === "media") return { uri: "areal-media://shot-1", mimeType: "image/png" };
    return first.promise;
  });
  const snapId = crypto.randomUUID();
  await pinSnapShot(snapId, newKey);
  await acceptSnapShot({
    id: snapId,
    name: "submitted-shot.png",
    mimeType: "image/png",
    sizeBytes: 3,
    dataUrl: "data:image/png;base64,AQID",
    source: {
      kind: "snap-shot",
      capturedAt: new Date().toISOString(),
      appName: "Editor",
      windowTitle: "Doc",
      accessibleText: "",
    },
  });
  open();
  await vi.waitFor(() => expect(host.querySelector('img[alt="submitted-shot.png"]')).toBeTruthy());
  await userEvent.click(input());
  await userEvent.keyboard("with-shot{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  create.resolve({ threadId: "shot-thread" });
  const targetKey = `areal-gui:draft:${projectId}:shot-thread`;
  await vi.waitFor(() => expect(action).toHaveBeenCalledWith("send", expect.anything()));
  expect(attachmentDrafts.get(targetKey) ?? []).toHaveLength(0);
  first.resolve({ turnId: "T1" });
  await vi.waitFor(() => expect(host.querySelector('img[alt="submitted-shot.png"]')).toBeNull());
  expect(attachmentDrafts.get(targetKey) ?? []).toHaveLength(0);
});

test("idle-captured draft without pinned expectedTurnId never wildcard-steers a newly started turn", async () => {
  const { render, action, input } = mount();
  // 空闲态下即使偏好为 steer，捕获发送意图时没有活动轮次（expectedTurnId 为空），
  // 派发前若有新轮 T2 启动，绝不能以通配方式误 steer T2，而应降级为 send(enqueue=true)。
  const firstGate = deferredReceipt();
  action
    .mockImplementationOnce(() => firstGate.promise)
    .mockResolvedValueOnce({ queued: true, queueItemId: "q-no-wildcard" });
  render("T0", "completed", [], false, { followUp: "steer" });
  await userEvent.click(input());
  await userEvent.keyboard("idle-first{Enter}idle-second{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  expect(action.mock.calls[0][0]).toBe("send");
  // 在 idle-second 等待出队期间，新轮次 T2 启动：idle-second 未锁定 T2，不得 wildcard steer T2。
  render("T2", "inProgress", [], false, { followUp: "steer" });
  firstGate.resolve({ turnId: "T1" });
  await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  expect(action.mock.calls[1]).toEqual([
    "send",
    expect.objectContaining({ text: "idle-second", enqueue: true }),
  ]);
});

test("post-transfer attachment follow-up during waitForReady routes to targetKey without stranding on :new", async () => {
  const opening = deferredReceipt();
  const { host, projectId, action, input, newKey, open, create, read } = mountNewChat(
    opening.promise,
  );
  action.mockReset().mockImplementation(async (name: string) => {
    if (name === "media") return { uri: "areal://blob/post-transfer-file", mimeType: "text/plain" };
    return { queued: true, queueItemId: "q-post-transfer" };
  });
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first-turn{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createReq = read.mock.calls.find(([name]) => name === "create")?.[1] as Data;
  const threadId = "thread";
  const targetKey = `areal-gui:draft:${projectId}:${threadId}`;
  // 建会先返回并完成首轮 outbox 迁移，此时 onOpen(waitForReady) 仍在 await 中。
  create.resolve({ threadId, commandId: createReq.requestId, turnId: "A" });
  await vi.waitFor(() => expect(getPendingMessage(targetKey)?.turnId).toBe("A"));
  expect(readOutbox(newKey)).toEqual([]);

  // 在 waitForReady 等待期间追加附件并回车追发：必须直接进入 targetKey，绝不滞留在 :new。
  const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(
    fileInput,
    new File(["attached body"], "late-followup.txt", { type: "text/plain" }),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="composer-attachment"]')?.textContent).toContain(
      "late-followup.txt",
    ),
  );
  await userEvent.click(input());
  await userEvent.keyboard("post-transfer-with-file{Enter}");
  await vi.waitFor(() => expect(input().textContent).toBe(""));
  expect(readOutbox(newKey)).toEqual([]);
  expect(readOutbox(targetKey)).toHaveLength(1);
  expect(readOutbox(targetKey)[0]).toMatchObject({
    text: "post-transfer-with-file",
    status: "waiting",
  });
  expect(readOutbox(targetKey)[0].files).toHaveLength(1);

  // waitForReady 结束后目标会话 Composer 接管并自动上传附件、派发该条追发。
  opening.resolve({});
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "media",
      expect.objectContaining({
        projectId,
        threadId,
        operation: "upload",
        mime: "text/plain",
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "send",
      expect.objectContaining({
        projectId,
        threadId,
        text: "post-transfer-with-file",
        attachments: [
          expect.objectContaining({
            name: "late-followup.txt",
            url: "areal://blob/post-transfer-file",
          }),
        ],
      }),
    ),
  );
  expect(readOutbox(newKey)).toEqual([]);
});

test("reload recovery preserves ready worktree.turnId when command.read is unknown and retains Stop until interrupt succeeds", async () => {
  const { root, projectId, newKey, draftKey, input, open, read, create, action } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createCall = read.mock.calls.find(([name]) => name === "create");
  expect(createCall).toBeDefined();
  const createRequestId = (createCall![1] as Data).requestId as string;
  await userEvent.keyboard("unsent-3");
  await userEvent.keyboard("{Escape}");
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);

  // 模拟整页刷新重挂载 DraftComposer：command.read 仍 unknown，仅 worktreeRead 返回 ready + turnId。
  flushSync(() => root.render(<div />));
  let failInterrupt = true;
  action.mockReset().mockImplementation(async (name: string) => {
    if (name === "stop" && failInterrupt) throw new Error("interrupt-network-error");
    return {};
  });
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) {
      return { outcomes: {} };
    }
    if (name === "workspace" && params.operation === "worktreeRead") {
      return {
        kind: "thread",
        requestId: createRequestId,
        projectId,
        parameters: {},
        state: "ready",
        threadId: "thread",
        turnId: "worktree-turn-1",
      };
    }
    return { data: [] };
  });
  open();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "stop",
      expect.objectContaining({
        projectId,
        threadId: "thread",
        turnId: "worktree-turn-1",
      }),
    ),
  );
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);
  expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId);

  // 恢复网络后再次检查：对 worktree.turnId 执行真实中断成功，随后才清理停止标记并打开线程（保留 unsent-3，绝不复活 sent-1）。
  failInterrupt = false;
  await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create-stop")).toBeNull());
  expect(localStorage.getItem(newKey + ":pending-create")).toBeNull();
  expect(action).toHaveBeenCalledWith(
    "queueEdit",
    expect.objectContaining({ projectId, threadId: "thread", operation: "pause" }),
  );
  const stopCalls = action.mock.calls.filter(
    ([name, params]) => name === "stop" && params.turnId === "worktree-turn-1",
  );
  expect(stopCalls).toHaveLength(2);
  expect(stopCalls[0][1].requestId).toBe(stopCalls[1][1].requestId);
  expect(localStorage.getItem(newKey + ":pending-create-stop-command")).toBeNull();
  expect(composerDraftStorage.getItem(draftKey)).toBe("unsent-3");
  expect(input().textContent).toBe("unsent-3");
});

test("lost Stop response persists stopCommandId across reload, blocks retain, and settles cleanly via original stop receipt without minting a new UUID", async () => {
  const { root, projectId, newKey, draftKey, input, open, read, create, action } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createCall = read.mock.calls.find(([name]) => name === "create");
  expect(createCall).toBeDefined();
  const createRequestId = (createCall![1] as Data).requestId as string;
  await userEvent.keyboard("unsent-3");
  await userEvent.keyboard("{Escape}");
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);

  // 第一次刷新后检查：Stop 发出但响应丢失（submissionUnknown），必须落盘原 stopCommandId 且禁止 retain 丢弃停止意图。
  flushSync(() => root.render(<div />));
  action.mockReset().mockImplementation(async (name: string, params: Data) => {
    if (name === "stop") {
      throw Object.assign(new Error("stop-response-lost"), {
        submissionUnknown: true,
        requestId: params.requestId,
      });
    }
    return {};
  });
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) {
      return {
        outcomes: {
          [createRequestId]: {
            accepted: true,
            status: "completed",
            threadId: "thread",
            turnId: "turn-stop-lost",
            operation: {
              method: "areal/thread/start",
              requestId: createRequestId,
              target: { kind: "thread", threadId: "thread" },
            },
          },
        },
      };
    }
    if (name === "workspace" && params.operation === "worktreeRead") {
      return { state: "missing" };
    }
    return { outcomes: {} };
  });
  open();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith(
      "stop",
      expect.objectContaining({
        projectId,
        threadId: "thread",
        turnId: "turn-stop-lost",
      }),
    ),
  );
  const firstStopCall = action.mock.calls.find(([name]) => name === "stop");
  const originalStopCommandId = (firstStopCall![1] as Data).requestId as string;
  expect(originalStopCommandId).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(newKey + ":pending-create-stop-command")!)).toMatchObject({
    creationRequestId: createRequestId,
    threadId: "thread",
    turnId: "turn-stop-lost",
    stopCommandId: originalStopCommandId,
  });
  // 未结算 Stop 意图存在时绝不暴露“保留原结果，返回草稿”按钮，防止 retain 清除停止意图。
  expect(
    Array.from(document.querySelectorAll("button")).some(
      (b) => b.textContent === "保留原结果，返回草稿",
    ),
  ).toBe(false);

  // 再次整页刷新：检查时优先对原 stopCommandId 核对回执，已受理后直接收口放行，不再新造 UUID 或再发 stop。
  flushSync(() => root.render(<div />));
  action.mockReset().mockResolvedValue({});
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) {
      return {
        outcomes: {
          [createRequestId]: {
            accepted: true,
            status: "completed",
            threadId: "thread",
            turnId: "turn-stop-lost",
            operation: {
              method: "areal/thread/start",
              requestId: createRequestId,
              target: { kind: "thread", threadId: "thread" },
            },
          },
        },
      };
    }
    if (name === "reconcile" && params.requestId === originalStopCommandId) {
      return {
        outcomes: {
          [originalStopCommandId]: {
            accepted: true,
            status: "completed",
            threadId: "thread",
            operation: {
              method: "turn/interrupt",
              requestId: originalStopCommandId,
              target: { kind: "thread", threadId: "thread" },
            },
          },
        },
      };
    }
    if (name === "workspace" && params.operation === "worktreeRead") {
      return { state: "missing" };
    }
    return { outcomes: {} };
  });
  open();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: createRequestId }),
  );
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create-stop")).toBeNull());
  expect(localStorage.getItem(newKey + ":pending-create-stop-command")).toBeNull();
  expect(localStorage.getItem(newKey + ":pending-create")).toBeNull();
  expect(action.mock.calls.filter(([name]) => name === "stop")).toHaveLength(0);
  expect(composerDraftStorage.getItem(draftKey)).toBe("unsent-3");
});

test("lost Stop retry reuses original stopCommandId and settles cleanly when turn already terminated (TARGET_CHANGED)", async () => {
  const { root, projectId, newKey, input, open, read, create, action } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createRequestId = (read.mock.calls.find(([name]) => name === "create")![1] as Data)
    .requestId as string;
  await userEvent.keyboard("{Escape}");
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId),
  );

  flushSync(() => root.render(<div />));
  const seenStopIds: string[] = [];
  action.mockReset().mockImplementation(async (name: string, params: Data) => {
    if (name === "stop") {
      seenStopIds.push(params.requestId as string);
      if (seenStopIds.length === 1) {
        throw Object.assign(new Error("network-drop"), { submissionUnknown: true });
      }
      throw Object.assign(new Error("TARGET_CHANGED"), { code: "TARGET_CHANGED" });
    }
    return {};
  });
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) {
      return {
        outcomes: {
          [createRequestId]: {
            accepted: true,
            status: "completed",
            threadId: "thread",
            turnId: "turn-terminal-1",
            operation: {
              method: "areal/thread/start",
              requestId: createRequestId,
              target: { kind: "thread", threadId: "thread" },
            },
          },
        },
      };
    }
    if (name === "workspace" && params.operation === "worktreeRead") {
      return { state: "missing" };
    }
    return { outcomes: {} };
  });
  open();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: createRequestId }),
  );
  await vi.waitFor(() => expect(seenStopIds).toHaveLength(1));
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);

  // 重新连接只查原停止请求；未找到终态时不能在后台自动重发中断。
  open({}, false);
  open();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: seenStopIds[0] }),
  );
  expect(seenStopIds).toHaveLength(1);
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(createRequestId);

  // 第二次检查复用同一个 stopCommandId；当轮次已终态（确定性 TARGET_CHANGED）时干净收口，不永久卡死。
  await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create-stop")).toBeNull());
  expect(seenStopIds).toHaveLength(2);
  expect(seenStopIds[1]).toBe(seenStopIds[0]);
  expect(localStorage.getItem(newKey + ":pending-create-stop-command")).toBeNull();
  expect(localStorage.getItem(newKey + ":pending-create")).toBeNull();
  expect(projectId).toBeTruthy();
});

test("reload and retain with unresolved C0 and pipelined follow-up F2 preserves F2 independent recovery record without wiping or replaying under a new ID", async () => {
  const { root, newKey, input, send, open, read, create, first, action } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createRequestId = (read.mock.calls.find(([name]) => name === "create")![1] as Data)
    .requestId as string;

  // 在 C0 在途时追发 F2，再继续输入未发送的 unsent-3。
  await userEvent.keyboard("follow-2{Enter}");
  await vi.waitFor(() => expect(action).toHaveBeenCalledWith("send", expect.anything()));
  const followCall = action.mock.calls.find(([name]) => name === "send");
  const f2RequestId = (followCall![1] as Data).requestId as string;
  expect((followCall![1] as Data).creationCommandId).toBe(createRequestId);
  await userEvent.keyboard("unsent-3");

  // C0 与 F2 的响应均丢失（submissionUnknown）。
  create.reject(
    Object.assign(new Error("lost-c0"), { submissionUnknown: true, requestId: createRequestId }),
  );
  first.reject(
    Object.assign(new Error("lost-f2"), { submissionUnknown: true, requestId: f2RequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );
  expect(listPipelinedPendingDrafts(newKey)).toEqual([
    expect.objectContaining({
      requestId: f2RequestId,
      text: "follow-2",
      creationCommandId: createRequestId,
    }),
  ]);

  // 整页刷新后 C0 仍 unknown，用户选择“保留原结果，返回草稿”。
  flushSync(() => root.render(<div />));
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) return { outcomes: {} };
    if (name === "workspace" && params.operation === "worktreeRead") return { state: "missing" };
    if (name === "create") {
      return { threadId: "thread-new", turnId: "turn-new", commandId: params.requestId };
    }
    return { data: [] };
  });
  action.mockReset().mockResolvedValue({});
  open();
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "检查操作状态", exact: true }).element()).toBeTruthy(),
  );
  await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      page.getByRole("button", { name: "保留原结果，返回草稿", exact: true }).element(),
    ).toBeTruthy(),
  );
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
  onTestFinished(() => confirmSpy.mockRestore());
  await page.getByRole("button", { name: "保留原结果，返回草稿", exact: true }).click();

  // retain 后：仅解锁未发送的 unsent-3；F2 独立恢复记录（原 commandId + 正文）完整保留，绝不清空也不回填重放。
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create")).toBeNull());
  expect(composerDraftStorage.getItem(newKey)).toBe("unsent-3");
  expect(input().textContent).toBe("unsent-3");
  expect(send().disabled).toBe(false);
  const retainedCreate = JSON.parse(
    localStorage.getItem(`${newKey}:retained-create:${createRequestId}`)!,
  );
  expect(retainedCreate.pipelined).toEqual([
    expect.objectContaining({
      requestId: f2RequestId,
      text: "follow-2",
      creationCommandId: createRequestId,
    }),
  ]);
  expect(readRetainedPipelinedDraft(newKey, f2RequestId)).toMatchObject({
    requestId: f2RequestId,
    text: "follow-2",
    creationCommandId: createRequestId,
  });
  expect(listPipelinedPendingDrafts(newKey)).toEqual([
    expect.objectContaining({
      requestId: f2RequestId,
      text: "follow-2",
      creationCommandId: createRequestId,
    }),
  ]);

  // 发送解锁后的 unsent-3：只以新 C1 发送 unsent-3，绝不以新 ID 重放 follow-2，也不破坏已保留的 F2 记录。
  await userEvent.click(send());
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({ firstMessage: { text: "unsent-3" } }),
    ),
  );
  expect(action.mock.calls.filter(([name]) => name === "send")).toHaveLength(0);
  expect(readRetainedPipelinedDraft(newKey, f2RequestId)).toMatchObject({
    requestId: f2RequestId,
    text: "follow-2",
    creationCommandId: createRequestId,
  });
  expect(listPipelinedPendingDrafts(newKey)).toEqual([
    expect.objectContaining({
      requestId: f2RequestId,
      text: "follow-2",
      creationCommandId: createRequestId,
    }),
  ]);
});

test("reload and retain promotes unsent-3 from :next:C0 without unlocking already-dispatched sent-1", async () => {
  const { root, newKey, input, send, open, read, create } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("sent-1{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const createCall = read.mock.calls.find(([name]) => name === "create");
  expect(createCall).toBeDefined();
  const createRequestId = (createCall![1] as Data).requestId as string;
  await userEvent.keyboard("unsent-3");
  expect(composerDraftStorage.getItem(nextDraftKey(newKey, createRequestId))).toBe("unsent-3");
  create.reject(
    Object.assign(new Error("lost"), { submissionUnknown: true, requestId: createRequestId }),
  );
  await vi.waitFor(() =>
    expect(localStorage.getItem(newKey + ":pending-create")).toBe(createRequestId),
  );

  // 模拟刷新重挂载：锁定态只展示未发送的 unsent-3，绝不复活已派发的 sent-1。
  flushSync(() => root.render(<div />));
  read.mockImplementation(async (name: string, params: Data) => {
    if (name === "reconcile" && params.requestId === createRequestId) return { outcomes: {} };
    if (name === "workspace" && params.operation === "worktreeRead") return { state: "missing" };
    return { data: [] };
  });
  open();
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "检查操作状态", exact: true }).element()).toBeTruthy(),
  );
  await vi.waitFor(() => expect(input().textContent).toBe("unsent-3"));
  expect(send().disabled).toBe(true);

  await page.getByRole("button", { name: "检查操作状态", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      page.getByRole("button", { name: "保留原结果，返回草稿", exact: true }).element(),
    ).toBeTruthy(),
  );
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
  onTestFinished(() => confirmSpy.mockRestore());
  await page.getByRole("button", { name: "保留原结果，返回草稿", exact: true }).click();

  // 保留原结果返回草稿后：unsent-3 晋升到 :new，:next:C0 被清理不孤立，sent-1 绝不解锁回填。
  await vi.waitFor(() => expect(localStorage.getItem(newKey + ":pending-create")).toBeNull());
  expect(composerDraftStorage.getItem(newKey)).toBe("unsent-3");
  expect(composerDraftStorage.getItem(nextDraftKey(newKey, createRequestId))).toBeNull();
  expect(input().textContent).toBe("unsent-3");
  expect(send().disabled).toBe(false);
  expect(localStorage.getItem(`${newKey}:retained-create:${createRequestId}`)).toBeTruthy();
});

test.each(["unknown", "storage"])("successful create keeps pending Stop on %s", async (mode) => {
  const { action, input, newKey, open, create, read } = mountNewChat();
  const stop = deferredReceipt();
  action
    .mockReset()
    .mockImplementation(async (name: string) => (name === "stop" ? stop.promise : {}));
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const requestId = read.mock.calls.find(([name]) => name === "create")![1].requestId;
  await userEvent.keyboard("{Escape}");
  const commandKey = newKey + ":pending-create-stop-command";
  if (mode === "storage") {
    const original = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === commandKey) throw new DOMException("full", "QuotaExceededError");
      original.call(this, key, value);
    });
    onTestFinished(() => spy.mockRestore());
  }
  create.resolve({ threadId: "thread", turnId: "turn" });
  if (mode === "unknown") {
    await vi.waitFor(() => expect(action).toHaveBeenCalledWith("stop", expect.anything()));
    const stopId = action.mock.calls.find(([name]) => name === "stop")![1].requestId;
    expect(JSON.parse(localStorage.getItem(commandKey)!)).toMatchObject({ stopCommandId: stopId });
    stop.reject(Object.assign(new Error("lost"), { submissionUnknown: true, requestId: stopId }));
  }
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "检查操作状态" }).element()).toBeTruthy(),
  );
  expect(localStorage.getItem(newKey + ":pending-create-stop")).toBe(requestId);
  expect(JSON.parse(localStorage.getItem(newKey + ":pending-create-request")!).requestId).toBe(
    requestId,
  );
  if (mode === "storage") expect(action).not.toHaveBeenCalledWith("stop", expect.anything());
  else
    expect(JSON.parse(localStorage.getItem(commandKey)!).stopCommandId).toBe(
      action.mock.calls.find(([name]) => name === "stop")![1].requestId,
    );
});

test("rejected Stop reconcile cannot interrupt after creation owner changes", async () => {
  const { action, newKey, open, read, projectId } = mountNewChat();
  const gate = deferredReceipt();
  localStorage.setItem(
    newKey + ":pending-create-request",
    JSON.stringify({ requestId: "old", projectId, firstMessage: { text: "first" } }),
  );
  localStorage.setItem(newKey + ":pending-create-stop", "old");
  localStorage.setItem(
    newKey + ":pending-create-stop-command",
    JSON.stringify({
      creationRequestId: "old",
      threadId: "thread",
      turnId: "turn",
      stopCommandId: "interrupt",
    }),
  );
  read.mockImplementation(async () => gate.promise);
  open({
    old: {
      accepted: true,
      threadId: "thread",
      turnId: "turn",
      operation: { requestId: "old", method: "areal/thread/start", target: { kind: "project" } },
    },
  });
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith("reconcile", { projectId, requestId: "interrupt" }),
  );
  localStorage.setItem(
    newKey + ":pending-create-request",
    JSON.stringify({ requestId: "new", projectId }),
  );
  gate.reject(new Error("offline"));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(action).not.toHaveBeenCalledWith("stop", expect.anything());
});

test("retain preserves unsent attachment follow-up when creation is unknown", async () => {
  const { host, input, newKey, open, read, create, action } = mountNewChat();
  open();
  await userEvent.click(input());
  await userEvent.keyboard("first{Enter}");
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith("create", expect.anything()));
  const requestId = read.mock.calls.find(([name]) => name === "create")![1].requestId;
  await userEvent.upload(
    host.querySelector<HTMLInputElement>('input[type="file"]')!,
    new File(["body"], "waiting.txt", { type: "text/plain" }),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="composer-attachment"]')?.textContent).toContain(
      "waiting.txt",
    ),
  );
  await userEvent.click(input());
  await userEvent.keyboard("follow{Enter}");
  await vi.waitFor(() => expect(readOutbox(newKey)[0]?.status).toBe("waiting"));
  const [waiting] = readOutbox(newKey);
  expect(waiting.files).toHaveLength(1);
  create.reject(Object.assign(new Error("lost"), { requestId, submissionUnknown: true }));
  read.mockImplementation(async () => ({ outcomes: {}, state: "missing" }));
  await page.getByRole("button", { name: "检查操作状态" }).click();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  onTestFinished(() => confirm.mockRestore());
  await page.getByRole("button", { name: "保留原结果，返回草稿" }).click();
  expect(readOutbox(newKey)).toEqual([
    expect.objectContaining({
      id: waiting.id,
      files: waiting.files,
      text: "follow",
      status: "failed",
    }),
  ]);
  expect(action).not.toHaveBeenCalledWith("send", expect.anything());
});

test("persistent editor queue capsule shares a flush seamless shell with composer surface at wide and narrow viewports", async () => {
  const { ComposerDock } = await import("@areal/harness-ui/compositions");
  const { enqueueDraft, updateDraft } = await import("./outbox.js");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const projectId = `proj-capsule-${crypto.randomUUID()}`;
  const threadId = `thread-capsule-${crypto.randomUUID()}`;
  const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
  onTestFinished(() => {
    for (const item of readOutbox(draftKey)) updateDraft(draftKey, item.id);
    root.unmount();
    host.remove();
  });
  const emptyContext = { skills: [], plugins: [], references: [], comments: [] };
  enqueueDraft(draftKey, {
    id: "failed-2",
    text: "2",
    files: [],
    steer: false,
    status: "failed",
    reason: "消息未发出",
    context: emptyContext,
  });
  enqueueDraft(draftKey, {
    id: "waiting-3",
    text: "3",
    files: [],
    steer: false,
    status: "waiting",
    context: emptyContext,
  });
  enqueueDraft(draftKey, {
    id: "waiting-4",
    text: "这是一个用于验证窄视口截断行为的较长排队消息内容",
    files: [],
    steer: false,
    status: "waiting",
    context: emptyContext,
  });
  const thread = {
    id: threadId,
    turns: [{ id: "t1", status: "inProgress", items: [] }],
  };
  const project = {
    id: projectId,
    name: "arca-kit",
    root: "/tmp/arca-kit",
    state: {
      connected: true,
      threads: { [threadId]: thread },
      queues: { [threadId]: { revision: 1, items: [] } },
      interactions: {},
    },
    configurations: { [threadId]: { revision: 1, options: { permissionPreset: "autoReview" } } },
    pending: [],
    outcomes: {},
    models: [{ providerId: "p", modelId: "gpt-6.1-terra", isDefault: true }],
    core: { features: { conversation: true, ordinaryTurnSubmit: true } },
  };
  function PersistentCapsuleHarness() {
    const bridge = usePersistentEditorBridge();
    bridge.beginParentRender();
    return (
      <ApplicationIntlProvider>
        <ComposerDock>
          <Composer
            key={`${projectId}:${threadId}`}
            project={project}
            thread={thread}
            action={vi.fn(async () => ({})) as unknown as Action}
            readAction={vi.fn(async () => ({})) as unknown as Action}
            onPanel={vi.fn()}
            onNew={vi.fn()}
            executionBlocked={false}
            persistentEditor={bridge}
          />
          <PersistentChatPromptEditor bridge={bridge} />
        </ComposerDock>
      </ApplicationIntlProvider>
    );
  }
  // 浏览器负责解析 color-mix 并合成半透明悬停背景，避免把 CSS 字符串当作最终像素。
  const context = document.createElement("canvas").getContext("2d")!;
  const pixel = (...colors: string[]) => {
    context.clearRect(0, 0, 1, 1);
    for (const color of colors) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    }
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
    expect(alpha).toBe(255);
    return "#" + [r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("");
  };
  for (const width of [768, 360]) {
    host.style.width = `${width}px`;
    flushSync(() => root.render(<PersistentCapsuleHarness />));
    const queue = host.querySelector<HTMLElement>(".composer-queue")!;
    const surface = host.querySelector<HTMLElement>(".composer-surface")!;
    expect(queue).toBeTruthy();
    expect(surface).toBeTruthy();
    const queueRect = queue.getBoundingClientRect();
    const surfaceRect = surface.getBoundingClientRect();
    // 队列托盘与主输入框之间零垂直缝隙、同宽左对齐，且接合边无双圆角割裂。
    expect(Math.abs(surfaceRect.top - queueRect.bottom)).toBeLessThanOrEqual(1);
    expect(Math.abs(surfaceRect.width - queueRect.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(surfaceRect.left - queueRect.left)).toBeLessThanOrEqual(1);
    const surfaceStyle = getComputedStyle(surface);
    const queueStyle = getComputedStyle(queue);
    expect(surfaceStyle.borderTopLeftRadius).toBe("0px");
    expect(surfaceStyle.borderTopRightRadius).toBe("0px");
    expect(queueStyle.borderBottomLeftRadius).toBe("0px");
    expect(queueStyle.borderBottomRightRadius).toBe("0px");
    expect(queueStyle.borderBottomWidth).toBe("0px");
    expect(queue.scrollWidth).toBeLessThanOrEqual(queue.clientWidth + 1);
    expect(surface.scrollWidth).toBeLessThanOrEqual(surface.clientWidth + 1);
    const failed = queue.querySelector<HTMLElement>('[data-delivery="failed"]')!;
    const status = failed.querySelector<HTMLElement>(".composer-queue-status")!;
    const marker = failed.querySelector<HTMLElement>(".composer-queue-handle")!;
    expect(marker.textContent).toBe("!");
    expect(status.textContent).toBe("未发出");
    for (const theme of ["light", "dark"]) {
      host.className = `aui-root ${theme}`;
      await userEvent.hover(failed);
      await Promise.all(failed.getAnimations().map((animation) => animation.finished));
      const background = pixel(queueStyle.backgroundColor);
      const hover = pixel(background, getComputedStyle(failed).backgroundColor);
      expect(hover).not.toBe(background);
      const markerStyle = getComputedStyle(marker);
      expect(pixel(markerStyle.color)).toBe(
        pixel(markerStyle.getPropertyValue("--color-status-error")),
      );
      for (const surfaceColor of [background, hover]) {
        const label = pixel(surfaceColor, getComputedStyle(status).color);
        expect(
          colorContrastRatio(label, surfaceColor),
          `${theme} ${label} on ${surfaceColor}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    // 聚焦输入框时，队列外框边框颜色与输入框保持联动一致。
    const inputEl = host.querySelector<HTMLElement>(".lexical-chat-input")!;
    await userEvent.click(inputEl);
    expect(surface.matches(":focus-within")).toBe(true);
    await vi.waitFor(() =>
      expect(getComputedStyle(queue).borderTopColor).toBe(
        getComputedStyle(surface).borderLeftColor,
      ),
    );
  }
});

test.each([
  {
    label: "wide-1440",
    viewport: [1440, 900] as const,
    paneWidth: null as number | null,
    modelId: "claude-sonnet-4-6",
  },
  {
    label: "narrow-1040",
    viewport: [1040, 800] as const,
    paneWidth: null as number | null,
    modelId: "claude-sonnet-4-6",
  },
  {
    label: "split-520",
    viewport: [1440, 900] as const,
    paneWidth: 520,
    modelId: "claude-sonnet-4-6-20260514-extended",
  },
  {
    label: "fit-360",
    viewport: [1440, 900] as const,
    paneWidth: 360,
    modelId: "claude-sonnet-4-6-20260514-extended",
  },
])(
  "G1-G5, G7, G8: post-send Draft->Active and follow-up typing/queueing keep zero-jitter geometry (%s)",
  async ({ label, viewport, paneWidth, modelId }) => {
    const { ComposerDock } = await import("@areal/harness-ui/compositions");
    await page.viewport(viewport[0], viewport[1]);
    const host = document.createElement("div");
    host.className = "aui-root light";
    Object.assign(host.style, {
      position: "fixed",
      inset: "0",
      display: "flex",
      flexDirection: "column",
      width: paneWidth ? `${paneWidth}px` : "100vw",
      height: "100vh",
      overflow: "hidden",
    });
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-g18-${label}-${crypto.randomUUID()}`;
    const threadId = `thread-g18-${label}`;
    const draftKey = `areal-gui:draft:${projectId}:new`;
    const activeKey = `areal-gui:draft:${projectId}:${threadId}`;
    localStorage.setItem(`${draftKey}:model`, `test/${modelId}`);
    localStorage.setItem(`${draftKey}:efforts`, JSON.stringify({ [`test/${modelId}`]: "high" }));
    localStorage.setItem(`${draftKey}:permission`, "autoReview");
    onTestFinished(() => {
      root.unmount();
      host.remove();
      for (const suffix of ["", ":model", ":efforts", ":permission", ":plan", ":service-tier"]) {
        localStorage.removeItem(`${draftKey}${suffix}`);
        localStorage.removeItem(`${activeKey}${suffix}`);
      }
      composerDraftStorage.removeItem(draftKey);
      composerDraftStorage.removeItem(activeKey);
    });

    const createGate = deferredReceipt();
    const prepareGate = deferredReceipt();
    const secondSendGate = deferredReceipt();
    const queueSendGate = deferredReceipt();
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        if (params.text === "second prompt") return secondSendGate.promise;
        if (params.text === "running follow up") return queueSendGate.promise;
        return { threadId, queued: true, queueItemId: "q1" };
      }
      if (name === "stop") return {};
      return {};
    }) as unknown as Action;
    const readAction = vi.fn(async (name: string, params: Data) => {
      if (name === "create") return createGate.promise;
      if (name === "manage" && params.operation === "context") {
        return {
          threadId,
          contextUsage: {
            kind: "ready",
            basis: {
              provider: "test",
              model: modelId,
              configurationRevision: 1,
              defaultModelRevision: null,
              turnId: "t1",
            },
            budget: {
              windowTokens: 10000,
              outputReserveTokens: 1000,
              inputLimitTokens: 9000,
              windowSource: "model",
            },
            scope: { kind: "assembledRequest", sequence: 1 },
            estimate: {
              tokens: 2500,
              parts: [{ kind: "conversation", name: "对话", estimatedTokens: 2500 }],
            },
          },
          sessionUsage: {
            scope: "ownTurns",
            usage: null,
            generation: {
              outputTokens: 0,
              durationMs: 0,
              measuredRequests: 0,
              unmeasuredRequests: 0,
              usageRequests: 0,
              missingUsageRequests: 0,
            },
            knownTurns: 1,
            unknownTurns: 0,
            partialTurns: 0,
          },
        };
      }
      return { data: [] };
    }) as unknown as Action;

    const baseProject = {
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes: {},
      modelCatalogReady: true,
      models: [
        {
          providerId: "test",
          modelId,
          isDefault: true,
          available: true,
          reasoningEffortOptions: ["low", "medium", "high"],
        },
      ],
      core: {
        instanceId: "inst-1",
        connectionGeneration: 1,
        features: {
          permissionPresets: true,
          permissionFullAccess: true,
          conversation: true,
          ordinaryTurnSubmit: true,
        },
      },
      state: { connected: true, threads: {}, queues: {}, interactions: {} },
      configurations: {},
    };

    type Phase = "draft" | "active-no-config" | "active-open" | "active-inspected" | "active-idle";
    let currentPhase: Phase = "draft";
    let activeTurnStatus: "inProgress" | "completed" = "inProgress";
    let activeTurnId = "t1";

    function buildState() {
      const thread: Data = {
        id: threadId,
        turns: [
          {
            id: activeTurnId,
            status: activeTurnStatus,
            items: [{ id: "u1", type: "userMessage", text: "first prompt" }],
          },
        ],
      };
      const configOpen: Data = {
        revision: 1,
        model: { providerId: "test", modelId },
        parameters: {},
        options: { permissionPreset: "autoReview" },
        permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
      };
      const configInspected: Data = {
        ...configOpen,
        modelName: modelId,
        resolvedParameters: { reasoningEffort: "high" },
      };
      const configurations: Record<string, Data> =
        currentPhase === "active-open"
          ? { [threadId]: configOpen }
          : currentPhase === "active-inspected" || currentPhase === "active-idle"
            ? { [threadId]: configInspected }
            : {};
      const project: Data = {
        ...baseProject,
        configurations,
        state: {
          ...baseProject.state,
          threads: currentPhase === "draft" ? {} : { [threadId]: thread },
          queues: { [threadId]: { revision: 1, items: [] } },
        },
      };
      return { project, thread };
    }

    function Harness({ phase, onOpened }: { phase: Phase; onOpened: () => void }) {
      const bridge = usePersistentEditorBridge();
      bridge.beginParentRender();
      const { project, thread } = buildState();
      const isDraft = phase === "draft";
      return (
        <ApplicationIntlProvider>
          <section className={`conversation-pane ${isDraft ? "draft-pane" : ""}`}>
            {isDraft ? (
              <div className="draft-greeting">
                <p>Greeting</p>
              </div>
            ) : (
              <div className="messages-shell">
                <div className="messages">
                  <div>Transcript</div>
                </div>
              </div>
            )}
            <div className={isDraft ? "draft-composer" : "active-composer"}>
              <ComposerDock>
                {isDraft ? (
                  <DraftComposer
                    key={project.id}
                    project={project}
                    backendReady
                    modelCatalogReady
                    action={action}
                    readAction={readAction}
                    prepareProject={async () => {
                      await prepareGate.promise;
                      return project;
                    }}
                    onOpen={async () => {
                      onOpened();
                    }}
                    onPanel={vi.fn()}
                    persistentEditor={bridge}
                  />
                ) : (
                  <Composer
                    key={`${project.id}:${thread.id}`}
                    project={project}
                    thread={thread}
                    action={action}
                    readAction={readAction}
                    onPanel={vi.fn()}
                    onNew={vi.fn()}
                    executionBlocked={false}
                    persistentEditor={bridge}
                  />
                )}
                <PersistentChatPromptEditor bridge={bridge} />
              </ComposerDock>
            </div>
          </section>
        </ApplicationIntlProvider>
      );
    }

    const rerender = (phase: Phase) => {
      currentPhase = phase;
      flushSync(() =>
        root.render(
          <Harness
            phase={phase}
            onOpened={() => {
              rerender("active-no-config");
            }}
          />,
        ),
      );
    };
    rerender("draft");

    // Settle initial layout & start rAF geometric + DOM identity sampler
    const waitFrames = async (count = 4) => {
      for (let i = 0; i < count; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    };
    const inputEl = host.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    await userEvent.click(inputEl);
    await userEvent.keyboard("first prompt");
    await waitFrames(4);

    type RectSample = {
      id: number;
      left: number;
      top: number;
      bottom: number;
      width: number;
      opacity: number;
      disabled: boolean;
      text: string;
      mode?: string;
    };
    type FrameSample = {
      phase: Phase;
      postSend: boolean;
      inputId: number | null;
      surfaceBottom: number | null;
      surfaceTop: number | null;
      toolbarTop: number | null;
      permission: RectSample | null;
      model: RectSample | null;
      effort: RectSample | null;
      meter: RectSample | null;
      primary: RectSample | null;
      adjacentStop: boolean;
      placeholder: boolean;
      unknownModelText: boolean;
      compactAttr: string | null;
      modelMaxWidth: string;
      queueGap: number | null;
      queueSurfaceRadius: string | null;
    };

    const nodeIds = new WeakMap<Element, number>();
    let nextNodeId = 0;
    const idOf = (el: Element | null) => {
      if (!el) return null;
      let id = nodeIds.get(el);
      if (!id) {
        id = ++nextNodeId;
        nodeIds.set(el, id);
      }
      return id;
    };
    const sampleEl = (el: Element | null): RectSample | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        id: idOf(el)!,
        left: r.left,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        opacity: Number(getComputedStyle(el).opacity),
        disabled: el instanceof HTMLButtonElement ? el.disabled : false,
        text: (el.textContent ?? "").trim(),
        mode: el instanceof HTMLElement ? el.dataset.actionMode : undefined,
      };
    };

    const frames: FrameSample[] = [];
    let sampling = true;
    let inPostSend = false;
    const recordFrame = () => {
      const bar = host.querySelector<HTMLElement>(".composer-toolbar:not([inert])");
      const surface = host.querySelector<HTMLElement>(".composer-surface");
      const queue = host.querySelector<HTMLElement>(".composer-queue");
      const permWrap = bar?.querySelector<HTMLElement>('[data-composer-collapse-priority="0"]');
      const permBtn = permWrap?.querySelector("button") ?? null;
      const modelBtn = bar?.querySelector('[data-testid="composer-model-trigger"]') ?? null;
      const effortBtn = bar?.querySelector('button[aria-label^="选择思考强度"]') ?? null;
      const meterBtn = bar?.querySelector('[data-testid="context-meter"]') ?? null;
      const primaryBtn =
        bar?.querySelector(
          '[data-testid="chat-send-button"], [data-action-mode="stop"]:not([data-testid="chat-adjacent-stop-button"]), [data-testid="chat-continue-button"]',
        ) ?? null;
      const surfaceRect = surface?.getBoundingClientRect();
      const queueRect = queue?.getBoundingClientRect();
      frames.push({
        phase: currentPhase,
        postSend: inPostSend,
        inputId: idOf(host.querySelector('[data-testid="chat-input"]')),
        surfaceBottom: surfaceRect?.bottom ?? null,
        surfaceTop: surfaceRect?.top ?? null,
        toolbarTop: bar?.getBoundingClientRect().top ?? null,
        permission: sampleEl(permBtn),
        model: sampleEl(modelBtn),
        effort: sampleEl(effortBtn),
        meter: sampleEl(meterBtn),
        primary: sampleEl(primaryBtn),
        adjacentStop: Boolean(bar?.querySelector('[data-testid="chat-adjacent-stop-button"]')),
        placeholder: Boolean(
          bar?.querySelector('[data-testid="composer-placeholder"], .w-20, .w-32'),
        ),
        unknownModelText: (bar?.textContent ?? "").includes("历史默认模型未知"),
        compactAttr: permWrap?.getAttribute("data-composer-compact") ?? null,
        modelMaxWidth: bar?.style.getPropertyValue("--composer-model-max-width") ?? "",
        queueGap: queueRect && surfaceRect ? Math.abs(surfaceRect.top - queueRect.bottom) : null,
        queueSurfaceRadius: queue && surface ? getComputedStyle(surface).borderTopLeftRadius : null,
      });
      if (sampling) requestAnimationFrame(recordFrame);
    };
    requestAnimationFrame(recordFrame);
    await waitFrames(3);

    // 1. Click Send on Draft (hold prepareProject across 3 rAF frames to observe F1 vs F2)
    inPostSend = true;
    await userEvent.click(
      host.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!,
    );
    await waitFrames(3);
    prepareGate.resolve({});
    await vi.waitFor(() => expect(readAction).toHaveBeenCalledWith("create", expect.anything()));
    await waitFrames(3);

    // 2. While Draft is creating, type follow-up and submit to queue
    await userEvent.keyboard("queued while creating");
    await waitFrames(3);
    await userEvent.keyboard("{Enter}");
    await waitFrames(3);

    // 3. Resolve create -> triggers onOpen -> active-no-config -> active-open -> active-inspected
    const createReqId = (readAction as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0] === "create",
    )![1].requestId;
    createGate.resolve({
      requestId: createReqId,
      commandId: createReqId,
      threadId,
      turnId: "t1",
    });
    await vi.waitFor(() => expect(currentPhase).toBe("active-no-config"));
    await waitFrames(3);
    rerender("active-open");
    await waitFrames(3);
    rerender("active-inspected");
    await waitFrames(3);

    // 4. Complete Turn 1 -> Idle -> Send Turn 2 (hold send receipt before turn projects!)
    inPostSend = false;
    activeTurnStatus = "completed";
    rerender("active-idle");
    await waitFrames(3);
    await userEvent.click(host.querySelector<HTMLElement>('[data-testid="chat-input"]')!);
    await userEvent.keyboard("second prompt");
    await waitFrames(2);
    inPostSend = true;
    await userEvent.click(
      host.querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!,
    );
    await waitFrames(3);
    secondSendGate.resolve({ threadId, turnId: "t2" });
    await waitFrames(3);
    activeTurnId = "t2";
    activeTurnStatus = "inProgress";
    rerender("active-inspected");
    await waitFrames(3);

    // 5. While Turn 2 is running, type follow-up & queue submit
    await userEvent.keyboard("running follow up");
    await waitFrames(3);
    await userEvent.keyboard("{Enter}");
    await waitFrames(3);
    queueSendGate.resolve({ threadId, queued: true, queueItemId: "q2" });
    await waitFrames(3);

    sampling = false;
    await waitFrames(2);

    const span = (values: number[]) =>
      values.length ? Number((Math.max(...values) - Math.min(...values)).toFixed(2)) : 999;

    const dx = {
      permission: span(frames.flatMap((f) => (f.permission ? [f.permission.left] : []))),
      model: span(frames.flatMap((f) => (f.model ? [f.model.left] : []))),
      effort: span(frames.flatMap((f) => (f.effort ? [f.effort.left] : []))),
      meter: span(frames.flatMap((f) => (f.meter ? [f.meter.left] : []))),
      primary: span(frames.flatMap((f) => (f.primary ? [f.primary.left] : []))),
    };
    const dw = {
      permission: span(frames.flatMap((f) => (f.permission ? [f.permission.width] : []))),
      model: span(frames.flatMap((f) => (f.model ? [f.model.width] : []))),
      effort: span(frames.flatMap((f) => (f.effort ? [f.effort.width] : []))),
      meter: span(frames.flatMap((f) => (f.meter ? [f.meter.width] : []))),
      primary: span(frames.flatMap((f) => (f.primary ? [f.primary.width] : []))),
    };
    const dySurfaceBottom = span(
      frames.flatMap((f) => (f.surfaceBottom !== null ? [f.surfaceBottom] : [])),
    );
    const dyToolbarTop = span(frames.flatMap((f) => (f.toolbarTop !== null ? [f.toolbarTop] : [])));
    const distinctNodes = {
      input: new Set(frames.map((f) => f.inputId).filter(Boolean)).size,
      permission: new Set(frames.map((f) => f.permission?.id).filter(Boolean)).size,
      model: new Set(frames.map((f) => f.model?.id).filter(Boolean)).size,
      effort: new Set(frames.map((f) => f.effort?.id).filter(Boolean)).size,
      meter: new Set(frames.map((f) => f.meter?.id).filter(Boolean)).size,
      primary: new Set(frames.map((f) => f.primary?.id).filter(Boolean)).size,
    };
    const placeholderFrames = frames.filter((f) => f.placeholder).length;
    const unknownModelFrames = frames.filter((f) => f.unknownModelText).length;
    const firstDimFrame = (key: "permission" | "model" | "effort") =>
      frames.findIndex((f) => (f[key]?.opacity ?? 1) < 0.9);
    const dimSyncDelta = Math.max(
      Math.abs(firstDimFrame("permission") - firstDimFrame("model")),
      Math.abs(firstDimFrame("effort") - firstDimFrame("model")),
    );
    const disabledSendFlashFrames = frames.filter(
      (f) => f.postSend && f.primary?.mode === "send" && f.primary.disabled,
    ).length;
    const compactToggles = frames.reduce(
      (count, f, i) => (i > 0 && f.compactAttr !== frames[i - 1].compactAttr ? count + 1 : count),
      0,
    );
    const maxWidthToggles = frames.reduce(
      (count, f, i) =>
        i > 0 && f.modelMaxWidth !== frames[i - 1].modelMaxWidth ? count + 1 : count,
      0,
    );
    const maxQueueGap = Math.max(
      0,
      ...frames.flatMap((f) => (f.queueGap !== null ? [f.queueGap] : [])),
    );
    const badQueueRadius = frames.filter(
      (f) => f.queueSurfaceRadius !== null && f.queueSurfaceRadius !== "0px",
    ).length;
    const adjacentStopFrames = frames.filter((f) => f.adjacentStop).length;

    const metrics = {
      label,
      totalFrames: frames.length,
      G1_dx: dx,
      G1_dw: dw,
      G2_dySurfaceBottom: dySurfaceBottom,
      G2_dyToolbarTop: dyToolbarTop,
      G3_distinctNodes: distinctNodes,
      G4_placeholderFrames: placeholderFrames,
      G4_unknownModelFrames: unknownModelFrames,
      G5_dimSyncDelta: dimSyncDelta,
      G5_disabledSendFlashFrames: disabledSendFlashFrames,
      G7_maxQueueGap: Number(maxQueueGap.toFixed(2)),
      G7_badQueueRadius: badQueueRadius,
      G8_compactToggles: compactToggles,
      G8_maxWidthToggles: maxWidthToggles,
      adjacentStopFrames,
    };
    console.log(`[G1-G8 METRICS ${label}]`, JSON.stringify(metrics));

    // G1: Horizontal zero-shift
    for (const [ctrl, val] of Object.entries(dx))
      expect.soft(val, `G1 dx.${ctrl}`).toBeLessThanOrEqual(1);
    for (const [ctrl, val] of Object.entries(dw))
      expect.soft(val, `G1 dw.${ctrl}`).toBeLessThanOrEqual(1);
    // G2: Vertical bottom-edge lock
    expect.soft(dySurfaceBottom, "G2 surfaceBottom").toBeLessThanOrEqual(1);
    expect.soft(dyToolbarTop, "G2 toolbarTop").toBeLessThanOrEqual(1);
    // G3: Zero unmount/remount
    for (const [ctrl, count] of Object.entries(distinctNodes))
      expect.soft(count, `G3 node.${ctrl}`).toBe(1);
    // G4: Zero placeholder / fallback flash
    expect.soft(placeholderFrames, "G4 placeholders").toBe(0);
    expect.soft(unknownModelFrames, "G4 unknownModel").toBe(0);
    // G5: Single-wave synchronized dimming + direct Send->Stop
    expect.soft(dimSyncDelta, "G5 dimSyncDelta").toBe(0);
    expect.soft(disabledSendFlashFrames, "G5 disabledSendFlash").toBe(0);
    // G7: Queue-Surface attachment integrity
    expect.soft(maxQueueGap, "G7 queueGap").toBeLessThanOrEqual(1);
    expect.soft(badQueueRadius, "G7 queueRadius").toBe(0);
    // G8: Zero toolbarFit churn
    expect.soft(compactToggles, "G8 compactToggles").toBe(0);
    expect.soft(maxWidthToggles, "G8 maxWidthToggles").toBe(0);
    expect.soft(adjacentStopFrames, "M1 adjacentStopFrames").toBe(0);
  },
);

test("G3, G4, G6, M8: cold/persisted thread send retains monotonic ContextMeter percentage and permission across connect + active + inspect", async () => {
  await page.viewport(1440, 900);
  const host = document.createElement("div");
  host.className = "aui-root light";
  document.body.append(host);
  const root = createRoot(host);
  const projectId = `proj-cold-${crypto.randomUUID()}`;
  const threadId = `thread-cold-${crypto.randomUUID()}`;
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });

  const contextGate1 = deferredReceipt();
  const contextGate2 = deferredReceipt();
  let contextCalls = 0;
  const action = vi.fn(async () => ({ threadId, turnId: "t2" })) as unknown as Action;
  const readAction = vi.fn(async (name: string, params: Data) => {
    if (name === "manage" && params.operation === "context") {
      contextCalls += 1;
      return contextCalls === 1 ? contextGate1.promise : contextGate2.promise;
    }
    return { data: [] };
  }) as unknown as Action;

  const historyTurn: Data = {
    id: "t1",
    status: "completed",
    configuration: { contextWindow: { windowTokens: 10000 } },
    usage: { inputTokens: 4000, outputTokens: 200 },
    generation: { usageRequests: 1 },
    items: [{ id: "m1", type: "agentMessage", text: "Done" }],
  };

  const renderState = (state: {
    connected: boolean;
    persistedHistory: boolean;
    active: boolean;
    hasConfig: boolean;
    hasPermissions: boolean;
    hasResolvedParams: boolean;
    connectionGeneration: number;
  }) => {
    const turns = state.active
      ? [historyTurn, { id: "t2", status: "inProgress", items: [] }]
      : [historyTurn];
    const thread: Data = {
      id: threadId,
      persistedHistory: state.persistedHistory,
      turns,
      desktop: {
        configuration: state.hasConfig
          ? {
              revision: 1,
              model: { providerId: "test", modelId: "claude-sonnet-4-6" },
              parameters: {},
              ...(state.hasResolvedParams
                ? {
                    resolvedParameters: { reasoningEffort: "medium" },
                    modelName: "claude-sonnet-4-6",
                  }
                : {}),
              options: { permissionPreset: "autoReview" },
              ...(state.hasPermissions
                ? {
                    permissions: {
                      reviewer: "model",
                      fullAccessAvailable: true,
                      resources: "deployment",
                    },
                  }
                : {}),
            }
          : undefined,
      },
    };
    const project: Data = {
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes: {},
      models: [
        {
          providerId: "test",
          modelId: "claude-sonnet-4-6",
          available: true,
          contextWindowTokens: 10000,
          effectiveContextWindowTokens: 10000,
          reasoningEffortOptions: ["low", "medium", "high"],
        },
      ],
      core: {
        instanceId: "inst-cold",
        connectionGeneration: state.connectionGeneration,
        features: state.connected
          ? { permissionPresets: true, permissionFullAccess: true, ordinaryTurnSubmit: true }
          : undefined,
      },
      configurations: thread.desktop.configuration
        ? { [threadId]: thread.desktop.configuration }
        : {},
      state: {
        connected: state.connected,
        threads: { [threadId]: thread },
        queues: { [threadId]: { revision: 1, items: [] } },
        interactions: {},
      },
    };
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <Composer
            project={project}
            thread={thread}
            action={action}
            readAction={readAction}
            onPanel={vi.fn()}
            onNew={vi.fn()}
            executionBlocked={false}
          />
        </ApplicationIntlProvider>,
      ),
    );
  };

  renderState({
    connected: false,
    persistedHistory: true,
    active: false,
    hasConfig: true,
    hasPermissions: false,
    hasResolvedParams: false,
    connectionGeneration: 1,
  });

  const sample = () => {
    const ring = host.querySelector<SVGCircleElement>(".context-ring-value");
    const percent =
      ring && getComputedStyle(ring).strokeOpacity !== "0"
        ? Math.round(parseFloat(ring.getAttribute("stroke-dasharray") ?? "0"))
        : 0;
    const perm = host.querySelector<HTMLButtonElement>(
      '[data-composer-collapse-priority="0"] button',
    );
    const meter = host.querySelector<HTMLButtonElement>('[data-testid="context-meter"]');
    const placeholder = Boolean(
      host.querySelector('[data-testid="composer-placeholder"], .w-20, .w-32'),
    );
    return {
      percent,
      permText: perm?.textContent?.trim() ?? "",
      meterNode: meter,
      placeholder,
    };
  };

  const waitFrames = async (count = 3) => {
    for (let i = 0; i < count; i++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  };

  await waitFrames(2);
  const s0 = sample();
  expect(s0.percent).toBe(42);
  expect(s0.permText).toBe("帮我审批");

  const samples: Array<ReturnType<typeof sample>> = [s0];
  let runningSample = true;
  const tick = () => {
    samples.push(sample());
    if (runningSample) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  // Step 1: Connect flips true, persistedHistory flips false, permissions not yet hydrated (M8 window)
  renderState({
    connected: true,
    persistedHistory: false,
    active: false,
    hasConfig: true,
    hasPermissions: false,
    hasResolvedParams: false,
    connectionGeneration: 2,
  });
  await waitFrames(3);

  // Step 2: Turn becomes inProgress; manage/context returns awaitingRequest (G6 cold->active drop)
  renderState({
    connected: true,
    persistedHistory: false,
    active: true,
    hasConfig: true,
    hasPermissions: true,
    hasResolvedParams: false,
    connectionGeneration: 2,
  });
  await vi.waitFor(() => expect(contextCalls).toBeGreaterThanOrEqual(1));
  contextGate1.resolve({
    threadId,
    contextUsage: {
      kind: "unavailable",
      reason: "awaitingRequest",
      basis: {
        provider: "test",
        model: "claude-sonnet-4-6",
        configurationRevision: 1,
        defaultModelRevision: null,
        turnId: "t2",
      },
      budget: {
        windowTokens: 10000,
        outputReserveTokens: 1000,
        inputLimitTokens: 9000,
        windowSource: "model",
      },
    },
    sessionUsage: {
      scope: "ownTurns",
      usage: null,
      generation: {
        outputTokens: 0,
        durationMs: 0,
        measuredRequests: 0,
        unmeasuredRequests: 0,
        usageRequests: 0,
        missingUsageRequests: 0,
      },
      knownTurns: 1,
      unknownTurns: 0,
      partialTurns: 0,
    },
  });
  await waitFrames(3);

  // Step 3: refreshInspections arrives with resolvedParameters (M4 scopeKey reset)
  renderState({
    connected: true,
    persistedHistory: false,
    active: true,
    hasConfig: true,
    hasPermissions: true,
    hasResolvedParams: true,
    connectionGeneration: 2,
  });
  await waitFrames(3);

  // Step 4: Live ready context returns 45%
  contextGate2.resolve({
    threadId,
    contextUsage: {
      kind: "ready",
      basis: {
        provider: "test",
        model: "claude-sonnet-4-6",
        configurationRevision: 1,
        defaultModelRevision: null,
        turnId: "t2",
      },
      budget: {
        windowTokens: 10000,
        outputReserveTokens: 1000,
        inputLimitTokens: 9000,
        windowSource: "model",
      },
      scope: { kind: "assembledRequest", sequence: 1 },
      estimate: {
        tokens: 4500,
        parts: [{ kind: "conversation", name: "对话", estimatedTokens: 4500 }],
      },
    },
    sessionUsage: {
      scope: "ownTurns",
      usage: null,
      generation: {
        outputTokens: 0,
        durationMs: 0,
        measuredRequests: 0,
        unmeasuredRequests: 0,
        usageRequests: 0,
        missingUsageRequests: 0,
      },
      knownTurns: 2,
      unknownTurns: 0,
      partialTurns: 0,
    },
  });
  await waitFrames(4);
  runningSample = false;
  await waitFrames(2);

  const minPercent = Math.min(...samples.map((s) => s.percent));
  const maxPercent = Math.max(...samples.map((s) => s.percent));
  const distinctMeters = new Set(samples.map((s) => s.meterNode).filter(Boolean)).size;
  const unsupportedPermFrames = samples.filter((s) => s.permText !== "帮我审批").length;
  const placeholderFrames = samples.filter((s) => s.placeholder).length;
  console.log(
    "[G6/M8 COLD METRICS]",
    JSON.stringify({
      minPercent,
      maxPercent,
      finalPercent: samples.at(-1)?.percent,
      distinctMeters,
      unsupportedPermFrames,
      placeholderFrames,
    }),
  );

  expect.soft(minPercent, "G6 monotonic percent >= 42").toBeGreaterThanOrEqual(42);
  expect.soft(samples.at(-1)?.percent, "G6 live updated to 45").toBe(45);
  expect.soft(distinctMeters, "G3 meter single node").toBe(1);
  expect.soft(unsupportedPermFrames, "M8 permission stays 帮我审批").toBe(0);
  expect.soft(placeholderFrames, "G4 zero placeholder").toBe(0);
});

test.each(["click", "escape"] as const)(
  "P1-1: %s Stop between dispatch and first receipt stops that exact accepted turn, clears on rejection, and never cancels a later turn",
  async (trigger) => {
    const { host, action, render, input, stop } = mount();
    render("T0", "completed", [], false, { configured: true });

    // 1. 派发发送后扣住回执（实时投影仍无运行轮次），在 dispatch->receipt 窗口触发 Stop / Esc。
    const send1 = deferredReceipt();
    const stopCalls: Data[] = [];
    action.mockImplementation(async (name: string, params: Data) => {
      if (name === "send") return send1.promise;
      if (name === "stop") {
        stopCalls.push(params);
        return {};
      }
      return {};
    });

    await userEvent.click(input());
    await userEvent.keyboard("first message{Enter}");
    await vi.waitFor(() => expect(action).toHaveBeenCalledWith("send", expect.anything()));
    await vi.waitFor(() => expect(stop()).toBeTruthy());

    if (trigger === "click") await userEvent.click(stop());
    else key(input(), { key: "Escape" });

    // 点击/按 Esc 后立即进入停止中反馈，且回执到达后立即中断该精确轮次 T1。
    await vi.waitFor(() => expect(stop()?.getAttribute("aria-busy")).toBe("true"));
    expect(stopCalls).toHaveLength(0);
    send1.resolve({ threadId: "thread", turnId: "T1" });
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0]).toMatchObject({ threadId: "thread", turnId: "T1" });

    // 2. 回执拒绝时清除待停止意图，绝不误停后续新发起的另一轮次 T2。
    render("T1", "interrupted", [], false, { configured: true });
    const sendReject = deferredReceipt();
    const sendLater = deferredReceipt();
    let nextSend = 0;
    action.mockImplementation(async (name: string, params: Data) => {
      if (name === "send") {
        nextSend += 1;
        return nextSend === 1 ? sendReject.promise : sendLater.promise;
      }
      if (name === "stop") {
        stopCalls.push(params);
        return {};
      }
      return {};
    });
    await userEvent.click(input());
    await userEvent.keyboard("rejected message{Enter}");
    await vi.waitFor(() => expect(nextSend).toBe(1));
    await vi.waitFor(() => expect(stop()).toBeTruthy());
    if (trigger === "click") await userEvent.click(stop());
    else key(input(), { key: "Escape" });
    await vi.waitFor(() => expect(stop()?.getAttribute("aria-busy")).toBe("true"));
    sendReject.reject(new Error("rejected by server"));
    await vi.waitFor(() => expect(stop()).toBeNull());
    expect(stopCalls).toHaveLength(1);

    // 发起后续新消息，未按 Stop 时绝不得触发旧意图中断 T2。
    await userEvent.click(input());
    await userEvent.keyboard("later clean message{Enter}");
    await vi.waitFor(() => expect(nextSend).toBe(2));
    sendLater.resolve({ threadId: "thread", turnId: "T2" });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(stopCalls).toHaveLength(1);

    // 3. dispatch->receipt 期间请求停止后发生 UNKNOWN，经恢复对账确认已受理 T3 时须中断 T3。
    render("T2", "completed", [], false, { configured: true });
    const sendUnknown = deferredReceipt();
    let unknownSendReqId = "";
    action.mockImplementation(async (name: string, params: Data) => {
      if (name === "send") {
        unknownSendReqId = String(params.requestId ?? "");
        return sendUnknown.promise;
      }
      if (name === "stop") {
        stopCalls.push(params);
        return {};
      }
      return {};
    });
    await userEvent.click(input());
    await userEvent.keyboard("unknown message{Enter}");
    await vi.waitFor(() => expect(unknownSendReqId).toBeTruthy());
    await vi.waitFor(() => expect(stop()).toBeTruthy());
    if (trigger === "click") await userEvent.click(stop());
    else key(input(), { key: "Escape" });
    await vi.waitFor(() => expect(stop()?.getAttribute("aria-busy")).toBe("true"));
    sendUnknown.reject(
      Object.assign(new Error("lost"), { submissionUnknown: true, requestId: unknownSendReqId }),
    );
    await vi.waitFor(() => expect(host.textContent).toContain("检查操作状态"));
    render("T2", "completed", [], false, {
      configured: true,
      outcomes: {
        [unknownSendReqId]: {
          accepted: true,
          threadId: "thread",
          turnId: "T3",
          operation: {
            method: "turn/start",
            requestId: unknownSendReqId,
            target: { kind: "thread", threadId: "thread" },
          },
        },
      },
    });
    await vi.waitFor(() => expect(stopCalls).toHaveLength(2));
    expect(stopCalls[1]).toMatchObject({ threadId: "thread", turnId: "T3" });
  },
);

test.each([true, false])(
  "P2-1: read-only profile preserves readOnly permission label across Draft->Active active-no-config handoff (presets=%s)",
  async (permissionPresets) => {
    const { ComposerDock } = await import("@areal/harness-ui/compositions");
    const host = document.createElement("div");
    host.className = "aui-root light";
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-ro-${permissionPresets}-${crypto.randomUUID()}`;
    const threadId = `thread-ro-${permissionPresets}`;
    const draftKey = `areal-gui:draft:${projectId}:new`;
    localStorage.setItem(`${draftKey}:model`, "test/claude-sonnet-4-6");
    localStorage.setItem(`${draftKey}:permission`, "autoReview");
    onTestFinished(() => {
      root.unmount();
      host.remove();
      for (const suffix of ["", ":model", ":permission", ":profile"]) {
        localStorage.removeItem(`${draftKey}${suffix}`);
      }
      composerDraftStorage.removeItem(draftKey);
    });

    const createGate = deferredReceipt();
    const action = vi.fn(async () => ({})) as unknown as Action;
    const readAction = vi.fn(async (name: string) => {
      if (name === "create") return createGate.promise;
      return { data: [] };
    }) as unknown as Action;

    const readOnlyProfile = { id: "ro-audit", revision: "1", name: "Audit", readOnly: true };
    const baseProject: Data = {
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [readOnlyProfile],
      defaultProfile: { id: "ro-audit", revision: "1" },
      outcomes: {},
      modelCatalogReady: true,
      models: [
        { providerId: "test", modelId: "claude-sonnet-4-6", isDefault: true, available: true },
      ],
      core: {
        instanceId: "inst-ro",
        connectionGeneration: 1,
        features: {
          permissionPresets,
          permissionFullAccess: false,
          conversation: true,
          ordinaryTurnSubmit: true,
        },
      },
      state: { connected: true, threads: {}, queues: {}, interactions: {} },
      configurations: {},
    };

    let opened = false;
    function Harness({ isActive }: { isActive: boolean }) {
      const bridge = usePersistentEditorBridge();
      bridge.beginParentRender();
      const thread: Data = {
        id: threadId,
        turns: [{ id: "t1", status: "inProgress", items: [] }],
      };
      const project: Data = {
        ...baseProject,
        // active-no-config 阶段尚未拿到 project.configurations[threadId]
        configurations: {},
        state: {
          ...baseProject.state,
          threads: isActive ? { [threadId]: thread } : {},
          queues: { [threadId]: { revision: 1, items: [] } },
        },
      };
      return (
        <ApplicationIntlProvider>
          <ComposerDock>
            {!isActive ? (
              <DraftComposer
                key={project.id}
                project={project}
                backendReady
                modelCatalogReady
                action={action}
                readAction={readAction}
                onOpen={async () => {
                  opened = true;
                  flushSync(() => root.render(<Harness isActive />));
                }}
                onPanel={vi.fn()}
                persistentEditor={bridge}
              />
            ) : (
              <Composer
                key={`${project.id}:${thread.id}`}
                project={project}
                thread={thread}
                action={action}
                readAction={readAction}
                onPanel={vi.fn()}
                onNew={vi.fn()}
                executionBlocked={false}
                persistentEditor={bridge}
              />
            )}
            <PersistentChatPromptEditor bridge={bridge} />
          </ComposerDock>
        </ApplicationIntlProvider>
      );
    }

    flushSync(() => root.render(<Harness isActive={false} />));
    const permBtn = () =>
      host.querySelector<HTMLButtonElement>('[data-composer-collapse-priority="0"] button')!;
    expect(permBtn().getAttribute("aria-label")).toContain("只读");

    await userEvent.click(host.querySelector<HTMLElement>('[data-testid="chat-input"]')!);
    await userEvent.keyboard("audit this repo{Enter}");
    await vi.waitFor(() => expect(readAction).toHaveBeenCalledWith("create", expect.anything()));
    const createReqId = (readAction as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0] === "create",
    )![1].requestId;
    createGate.resolve({ requestId: createReqId, commandId: createReqId, threadId, turnId: "t1" });
    await vi.waitFor(() => expect(opened).toBe(true));

    // active-no-config 阶段必须保持“只读”，绝不误闪“帮我审批”或“不支持”。
    expect(permBtn().getAttribute("aria-label")).toContain("只读");
    expect(permBtn().getAttribute("aria-label")).not.toContain("帮我审批");
    expect(permBtn().getAttribute("aria-label")).not.toContain("不支持");
  },
);

test("P2-2: archived implicit model pinned to prior defaultModelRevision is never mislabeled as today's default before inspect returns", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  const projectId = `proj-p22-${crypto.randomUUID()}`;
  const threadId = `thread-p22-${crypto.randomUUID()}`;
  const thread: Data = {
    id: threadId,
    turns: [{ id: "t0", status: "completed", items: [] }],
  };
  const project: Data = {
    id: projectId,
    root: "/workspace",
    pending: [],
    profiles: [],
    outcomes: {},
    models: [
      { providerId: null, modelId: "today-default-b", displayName: "Model B", available: true },
    ],
    core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
    configurations: {
      [threadId]: {
        revision: 1,
        model: null,
        defaultModelRevision: "rev-A",
        parameters: {},
        options: { permissionPreset: "autoReview" },
        permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
      },
    },
    state: {
      connected: true,
      threads: { [threadId]: thread },
      queues: { [threadId]: { revision: 1, items: [] } },
      interactions: {},
    },
  };
  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <Composer
          project={project}
          thread={thread}
          action={vi.fn(async () => ({})) as unknown as Action}
          readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
          onPanel={vi.fn()}
          onNew={vi.fn()}
          executionBlocked={false}
        />
      </ApplicationIntlProvider>,
    ),
  );
  const modelTrigger = host.querySelector<HTMLButtonElement>(
    '[data-testid="composer-model-trigger"]',
  )!;
  expect(modelTrigger.textContent).not.toContain("Model B");
  expect(modelTrigger.textContent).not.toContain("today-default-b");
  expect(modelTrigger.textContent).toContain("历史默认模型未知");
});

test("R2 P1-1: receipt-bound Stop targets exact turn A, never substitutes B, persists across reload, and honors two-step Draft -> Active handoff", async () => {
  // (a) Direct acceptance with [A(completed), B(inProgress)] -> 0 Stop calls, never B.
  {
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-r2-p1a-${crypto.randomUUID()}`;
    const threadId = `thread-r2-p1a-${crypto.randomUUID()}`;
    const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
    let resolveSend!: (value: Data) => void;
    const stopCalls: Data[] = [];
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        return await new Promise<Data>((resolve) => {
          resolveSend = resolve;
        });
      }
      if (name === "stop") stopCalls.push(params);
      return {};
    }) as unknown as Action;
    const makeProject = (turns: Data[]): Data => ({
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes: {},
      models: [{ providerId: "test", modelId: "m1", displayName: "Model 1", available: true }],
      core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
      configurations: {
        [threadId]: {
          revision: 1,
          model: { providerId: "test", modelId: "m1" },
          parameters: {},
          options: { permissionPreset: "autoReview" },
          permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
        },
      },
      state: {
        connected: true,
        threads: { [threadId]: { id: threadId, turns } },
        queues: { [threadId]: { revision: 1, items: [] } },
        interactions: {},
      },
    });
    const renderView = (turns: Data[]) => {
      const project = makeProject(turns);
      const thread = project.state.threads[threadId];
      flushSync(() =>
        root.render(
          <ApplicationIntlProvider>
            <Composer
              project={project}
              thread={thread}
              action={action}
              readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
            />
          </ApplicationIntlProvider>,
        ),
      );
    };
    onTestFinished(() => {
      setPendingMessage(draftKey);
      markSending(draftKey, false);
      releaseSettledStops(projectId, { id: threadId, turns: [] }, {});
      root.unmount();
      host.remove();
    });

    renderView([{ id: "t0", status: "completed", items: [] }]);
    await userEvent.click(host.querySelector(".lexical-chat-input")!);
    await userEvent.keyboard("send A{Enter}");
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"));

    // 点击 Stop（派发后回执前）
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')).toBeTruthy(),
    );
    await userEvent.click(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!);
    await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));

    // 在 A 回执到达前，live projection 已经进入 [A(completed), B(inProgress)]
    renderView([
      { id: "turn-A", status: "completed", items: [] },
      { id: "turn-B", status: "inProgress", items: [] },
    ]);
    resolveSend({ turnId: "turn-A", commandId: "cmd-A" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stopCalls).toHaveLength(0);
  }

  // (b) Direct acceptance with [B(inProgress)] only (A absent) -> stops A itself, NEVER B.
  {
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-r2-p1b-${crypto.randomUUID()}`;
    const threadId = `thread-r2-p1b-${crypto.randomUUID()}`;
    const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
    let resolveSend!: (value: Data) => void;
    const stopCalls: Data[] = [];
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        return await new Promise<Data>((resolve) => {
          resolveSend = resolve;
        });
      }
      if (name === "stop") stopCalls.push(params);
      return {};
    }) as unknown as Action;
    const makeProject = (turns: Data[]): Data => ({
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes: {},
      models: [{ providerId: "test", modelId: "m1", displayName: "Model 1", available: true }],
      core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
      configurations: {
        [threadId]: {
          revision: 1,
          model: { providerId: "test", modelId: "m1" },
          parameters: {},
          options: { permissionPreset: "autoReview" },
          permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
        },
      },
      state: {
        connected: true,
        threads: { [threadId]: { id: threadId, turns } },
        queues: { [threadId]: { revision: 1, items: [] } },
        interactions: {},
      },
    });
    const renderView = (turns: Data[]) => {
      const project = makeProject(turns);
      const thread = project.state.threads[threadId];
      flushSync(() =>
        root.render(
          <ApplicationIntlProvider>
            <Composer
              project={project}
              thread={thread}
              action={action}
              readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
            />
          </ApplicationIntlProvider>,
        ),
      );
    };
    onTestFinished(() => {
      setPendingMessage(draftKey);
      markSending(draftKey, false);
      releaseSettledStops(
        projectId,
        { id: threadId, turns: [{ id: "turn-A", status: "interrupted" }] },
        {},
      );
      root.unmount();
      host.remove();
    });

    renderView([{ id: "t0", status: "completed", items: [] }]);
    await userEvent.click(host.querySelector(".lexical-chat-input")!);
    await userEvent.keyboard("send A absent{Enter}");
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"));

    await vi.waitFor(() =>
      expect(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')).toBeTruthy(),
    );
    await userEvent.click(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!);
    await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));

    // live projection 仅有 B(inProgress)，A 不在列表中
    renderView([{ id: "turn-B", status: "inProgress", items: [] }]);
    resolveSend({ turnId: "turn-A", commandId: "cmd-A-absent" });
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0].turnId).toBe("turn-A");
  }

  // (c) Reload-while-held persists stopOnAcceptance immediately into :pending-outbox;
  // recovered acceptance with [A(completed), B(inProgress)] -> 0 Stop calls, never B;
  // recovered acceptance with empty turns -> stops exact A.
  {
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-r2-p1c-${crypto.randomUUID()}`;
    const threadId = `thread-r2-p1c-${crypto.randomUUID()}`;
    const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
    let sentRequestId = "";
    const stopCalls: Data[] = [];
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        sentRequestId = String(params.requestId ?? "");
        return await new Promise<Data>(() => {});
      }
      if (name === "stop") stopCalls.push(params);
      return {};
    }) as unknown as Action;
    const makeProject = (turns: Data[], outcomes: Data = {}): Data => ({
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes,
      models: [{ providerId: "test", modelId: "m1", displayName: "Model 1", available: true }],
      core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
      configurations: {
        [threadId]: {
          revision: 1,
          model: { providerId: "test", modelId: "m1" },
          parameters: {},
          options: { permissionPreset: "autoReview" },
          permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
        },
      },
      state: {
        connected: true,
        threads: { [threadId]: { id: threadId, turns } },
        queues: { [threadId]: { revision: 1, items: [] } },
        interactions: {},
      },
    });
    const renderView = (turns: Data[], outcomes: Data = {}) => {
      const project = makeProject(turns, outcomes);
      const thread = project.state.threads[threadId];
      flushSync(() =>
        root.render(
          <ApplicationIntlProvider>
            <Composer
              project={project}
              thread={thread}
              action={action}
              readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
            />
          </ApplicationIntlProvider>,
        ),
      );
    };
    onTestFinished(() => {
      setPendingMessage(draftKey);
      markSending(draftKey, false);
      composerDraftStorage.removeItem(`${draftKey}:pending-outbox`);
      localStorage.removeItem(`${draftKey}:pending`);
      releaseSettledStops(
        projectId,
        { id: threadId, turns: [{ id: "turn-A-rec", status: "interrupted" }] },
        {},
      );
      root.unmount();
      host.remove();
    });

    renderView([{ id: "t0", status: "completed", items: [] }]);
    await userEvent.click(host.querySelector(".lexical-chat-input")!);
    await userEvent.keyboard("reload while held{Enter}");
    await vi.waitFor(() => expect(sentRequestId).not.toBe(""));

    // 点击 Stop 后，即使 send Promise 仍在挂起，:pending-outbox 也必须立即持久化 stopOnAcceptance: true
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')).toBeTruthy(),
    );
    await userEvent.click(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!);
    await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));
    const persistedRaw = composerDraftStorage.getItem(`${draftKey}:pending-outbox`);
    expect(persistedRaw).toBeTruthy();
    const persisted = JSON.parse(persistedRaw!);
    expect(persisted.stopOnAcceptance).toBe(true);

    // 模拟页面重载（清空内存态但保留持久化 :pending 与 :pending-outbox），恢复到 [A(completed), B(inProgress)] -> 0 次 Stop，不误杀 B
    const savedPendingOutbox = persistedRaw!;
    flushSync(() => root.render(<></>));
    setPendingMessage(draftKey);
    markSending(draftKey, false);
    const recoveredOutcome = {
      [sentRequestId]: {
        accepted: true,
        threadId,
        turnId: "turn-A-rec",
        operation: {
          method: "turn/start",
          requestId: sentRequestId,
          target: { kind: "thread", threadId },
        },
      },
    };
    renderView(
      [
        { id: "turn-A-rec", status: "completed", items: [] },
        { id: "turn-B-rec", status: "inProgress", items: [] },
      ],
      recoveredOutcome,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stopCalls).toHaveLength(0);

    // 再次恢复到空投影 []：必须精确停止 turn-A-rec
    flushSync(() => root.render(<></>));
    localStorage.setItem(`${draftKey}:pending`, sentRequestId);
    composerDraftStorage.setItem(`${draftKey}:pending-outbox`, savedPendingOutbox);
    renderView([], recoveredOutcome);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0].turnId).toBe("turn-A-rec");
  }

  // (d) Two-step Draft -> Active first-send handoff (sendFirstDraftTurn) honors Stop/Esc.
  {
    const projectId = `proj-r2-p1d-${crypto.randomUUID()}`;
    const threadId = `thread-r2-p1d-${crypto.randomUUID()}`;
    const targetKey = `areal-gui:draft:${projectId}:${threadId}`;
    let resolveSend!: (value: Data) => void;
    const stopCalls: Data[] = [];
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        return await new Promise<Data>((resolve) => {
          resolveSend = resolve;
        });
      }
      if (name === "stop") stopCalls.push(params);
      return {};
    }) as unknown as Action;
    const owner: Data = {
      id: projectId,
      root: "/workspace",
      pending: [],
      outcomes: {},
      core: { instanceId: "core-1", connectionGeneration: 1 },
      state: { connected: true, threads: { [threadId]: { id: threadId, turns: [] } } },
    };
    setPendingMessage(targetKey, {
      draftId: "draft-first-1",
      text: "two-step first turn",
      files: [],
      previousUserIds: [],
    });
    onTestFinished(() => {
      setPendingMessage(targetKey);
      composerDraftStorage.removeItem(`${targetKey}:pending-outbox`);
      localStorage.removeItem(`${targetKey}:pending`);
      releaseSettledStops(
        projectId,
        { id: threadId, turns: [{ id: "turn-draft-1", status: "interrupted" }] },
        {},
      );
    });

    const firstDraft = {
      id: "draft-first-1",
      text: "two-step first turn",
      files: [],
      steer: false,
      status: "active" as const,
      context: { skills: [], plugins: [], references: [], comments: [] },
    };
    const sendPromise = sendFirstDraftTurn(
      { action, readAction: vi.fn(async () => ({ projects: [owner] })) as unknown as Action },
      {
        owner,
        first: firstDraft,
        threadId,
        value: "two-step first turn",
        files: [],
        submittedInput: composerInput("two-step first turn", []),
        targetKey,
        t: (id: string) => id,
        goalMode: false,
        onDispatch: vi.fn(),
      },
    );
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"));

    // 在两步交接等待首个 turn.start 回执期间触发 Stop/Esc（共用 stopConversationTurn）
    await stopConversationTurn(action, owner, { id: threadId, turns: [] });
    expect(turnStoppingSnapshot(owner, threadId)).toBe(true);
    const saved = JSON.parse(composerDraftStorage.getItem(`${targetKey}:pending-outbox`) ?? "{}");
    expect(saved.stopOnAcceptance).toBe(true);

    resolveSend({ turnId: "turn-draft-1", commandId: "cmd-draft-1" });
    await sendPromise;
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0].turnId).toBe("turn-draft-1");
  }
});

test.each(["click", "escape"] as const)(
  "R3 P1-1: unprojected recovered A without Stop never preempts %s Stop for a newer active send B",
  async (trigger) => {
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const projectId = `proj-r3-p1a-${trigger}-${crypto.randomUUID()}`;
    const threadId = `thread-r3-p1a-${trigger}-${crypto.randomUUID()}`;
    const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
    let resolveB!: (value: Data) => void;
    let reqB = "";
    const stopCalls: Data[] = [];
    const action = vi.fn(async (name: string, params: Data) => {
      if (name === "send") {
        reqB = String(params.requestId ?? "");
        return await new Promise<Data>((resolve) => {
          resolveB = resolve;
        });
      }
      if (name === "stop") stopCalls.push(params);
      return {};
    }) as unknown as Action;
    const makeProject = (turns: Data[], outcomes: Data = {}): Data => ({
      id: projectId,
      root: "/workspace",
      pending: [],
      profiles: [],
      outcomes,
      models: [{ providerId: "test", modelId: "m1", displayName: "Model 1", available: true }],
      core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
      configurations: {
        [threadId]: {
          revision: 1,
          model: { providerId: "test", modelId: "m1" },
          parameters: {},
          options: { permissionPreset: "autoReview" },
          permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
        },
      },
      state: {
        connected: true,
        threads: { [threadId]: { id: threadId, turns } },
        queues: { [threadId]: { revision: 1, items: [] } },
        interactions: {},
      },
    });
    const renderView = (turns: Data[], outcomes: Data = {}) => {
      const project = makeProject(turns, outcomes);
      const thread = project.state.threads[threadId];
      flushSync(() =>
        root.render(
          <ApplicationIntlProvider>
            <Composer
              project={project}
              thread={thread}
              action={action}
              readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
              onPanel={vi.fn()}
              onNew={vi.fn()}
              executionBlocked={false}
            />
          </ApplicationIntlProvider>,
        ),
      );
    };
    onTestFinished(() => {
      setPendingMessage(draftKey);
      markSending(draftKey, false);
      composerDraftStorage.removeItem(`${draftKey}:pending-outbox`);
      localStorage.removeItem(`${draftKey}:pending`);
      releaseSettledStops(
        projectId,
        {
          id: threadId,
          turns: [
            { id: "turn-A-stale", status: "completed" },
            { id: "turn-B-new", status: "interrupted" },
          ],
        },
        {},
      );
      root.unmount();
      host.remove();
    });

    // 1. 恢复一笔未请求过 Stop 的 send A（回执确认 accepted turn-A-stale），实时投影仍为空 []。
    const reqA = `req-A-${crypto.randomUUID()}`;
    localStorage.setItem(`${draftKey}:pending`, reqA);
    savePendingDraft(draftKey, reqA, {
      id: "draft-A",
      text: "send A",
      files: [],
      steer: false,
      status: "unknown",
      requestId: reqA,
      context: { skills: [], plugins: [], references: [], comments: [] },
    });
    renderView([], {
      [reqA]: {
        accepted: true,
        threadId,
        turnId: "turn-A-stale",
        operation: {
          method: "turn/start",
          requestId: reqA,
          target: { kind: "thread", threadId },
        },
      },
    });
    await vi.waitFor(() => expect(localStorage.getItem(`${draftKey}:pending`)).toBeNull());
    expect(stopCalls).toHaveLength(0);

    // 2. 仍保持实时投影为空 []，发送新消息 B 并扣住 B 的回执。
    const inputEl = host.querySelector<HTMLElement>(".lexical-chat-input")!;
    await userEvent.click(inputEl);
    await userEvent.keyboard("send B{Enter}");
    await vi.waitFor(() => expect(resolveB).toBeTypeOf("function"));
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')).toBeTruthy(),
    );

    // 3. 点击 Stop 或按 Esc：绝不得误停旧恢复目标 turn-A-stale，必须把停止意图记在 B 上。
    if (trigger === "click") {
      await userEvent.click(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!);
    } else {
      key(inputEl, { key: "Escape" });
    }
    await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));
    expect(stopCalls).toHaveLength(0);
    const savedB = JSON.parse(composerDraftStorage.getItem(`${draftKey}:pending-outbox`) ?? "{}");
    expect(savedB.requestId).toBe(reqB);
    expect(savedB.stopOnAcceptance).toBe(true);

    // 4. B 回执到达后，仅中断 turn-B-new。
    resolveB({ turnId: "turn-B-new", commandId: reqB });
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0].turnId).toBe("turn-B-new");
  },
);

test("R3 P1-2: multi-tab Stop in sender A never mutates sender B's stored :pending-outbox record", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const projectId = `proj-r3-p1b-${crypto.randomUUID()}`;
  const threadId = `thread-r3-p1b-${crypto.randomUUID()}`;
  const draftKey = `areal-gui:draft:${projectId}:${threadId}`;
  let reqA = "";
  const stopCalls: Data[] = [];
  const action = vi.fn(async (name: string, params: Data) => {
    if (name === "send") {
      reqA = String(params.requestId ?? "");
      return await new Promise<Data>(() => {});
    }
    if (name === "stop") stopCalls.push(params);
    return {};
  }) as unknown as Action;
  const project: Data = {
    id: projectId,
    root: "/workspace",
    pending: [],
    profiles: [],
    outcomes: {},
    models: [{ providerId: "test", modelId: "m1", displayName: "Model 1", available: true }],
    core: { features: { permissionPresets: true, ordinaryTurnSubmit: true } },
    configurations: {
      [threadId]: {
        revision: 1,
        model: { providerId: "test", modelId: "m1" },
        parameters: {},
        options: { permissionPreset: "autoReview" },
        permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
      },
    },
    state: {
      connected: true,
      threads: {
        [threadId]: { id: threadId, turns: [{ id: "t0", status: "completed", items: [] }] },
      },
      queues: { [threadId]: { revision: 1, items: [] } },
      interactions: {},
    },
  };
  onTestFinished(() => {
    setPendingMessage(draftKey);
    markSending(draftKey, false);
    composerDraftStorage.removeItem(`${draftKey}:pending-outbox`);
    localStorage.removeItem(`${draftKey}:pending`);
    releaseSettledStops(projectId, { id: threadId, turns: [] }, {});
    root.unmount();
    host.remove();
  });

  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <Composer
          project={project}
          thread={project.state.threads[threadId]}
          action={action}
          readAction={vi.fn(async () => ({ data: [] })) as unknown as Action}
          onPanel={vi.fn()}
          onNew={vi.fn()}
          executionBlocked={false}
        />
      </ApplicationIntlProvider>,
    ),
  );

  // Tab A 派发 send A，随后同源 Tab B 派发 send B 并接管共享存储中的 :pending-outbox。
  await userEvent.click(host.querySelector(".lexical-chat-input")!);
  await userEvent.keyboard("from tab A{Enter}");
  await vi.waitFor(() => expect(reqA).not.toBe(""));
  await vi.waitFor(() =>
    expect(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')).toBeTruthy(),
  );

  const reqB = `req-tab-B-${crypto.randomUUID()}`;
  savePendingDraft(draftKey, reqB, {
    id: "draft-tab-B",
    text: "from tab B",
    files: [],
    steer: false,
    status: "active",
    requestId: reqB,
    context: { skills: [], plugins: [], references: [], comments: [] },
  });

  // Tab A 在未收到回执前点击 Stop：只标记 A 自己的内存态，绝不得改写共享存储里属于 Tab B 的记录！
  await userEvent.click(host.querySelector<HTMLButtonElement>('[data-action-mode="stop"]')!);
  await vi.waitFor(() => expect(getPendingMessage(draftKey)?.stopRequested).toBe(true));

  const storedAfterStop = JSON.parse(
    composerDraftStorage.getItem(`${draftKey}:pending-outbox`) ?? "{}",
  );
  expect(storedAfterStop.requestId).toBe(reqB);
  expect(storedAfterStop.stopOnAcceptance).toBeUndefined();
  expect(stopCalls).toHaveLength(0);
});

test("R3 P2: LazyBugReportDialog defers initial mount and preserves unsaved draft across close and reopen", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const services = {
    call: vi.fn(async () => ({ reports: [] })),
    snapshot: vi.fn(async () => ({ projects: [] })),
    subscribe: vi.fn(() => () => {}),
  } as unknown as PlatformServices;
  const renderDialog = (open: boolean) => {
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <LazyBugReportDialog open={open} onClose={vi.fn()} services={services} />
        </ApplicationIntlProvider>,
      ),
    );
  };
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });

  // 初始关闭时不挂载对话框内容（保持懒加载启动收益）。
  renderDialog(false);
  expect(document.querySelector("#bug-description")).toBeNull();

  // 首次打开后输入未保存草稿。
  renderDialog(true);
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLTextAreaElement>("#bug-description")).toBeTruthy(),
  );
  const textarea = document.querySelector<HTMLTextAreaElement>("#bug-description")!;
  await userEvent.click(textarea);
  await userEvent.type(textarea, "unsaved bug draft text");
  expect(textarea.value).toBe("unsaved bug draft text");

  // 关闭后再重新打开：未保存草稿必须完整保留。
  renderDialog(false);
  renderDialog(true);
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLTextAreaElement>("#bug-description")?.value).toBe(
      "unsaved bug draft text",
    ),
  );
});
