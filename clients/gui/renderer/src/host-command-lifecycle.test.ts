import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { createHostCommandLifecycle, settleHostCommand } from "./host-command-lifecycle.js";

import {
  stopConversationTurn,
  stopSpecificTurn,
  releaseSettledStops,
  turnStoppingSnapshot,
} from "./conversationStop.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useConversationEscape } from "./useConversationEscape.js";
import { composerSubmitControl } from "./composer/ComposerToolbar.js";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import { recoveredOutcome } from "./recoveryPresentation.js";
import { setPendingMessage } from "./pendingMessage.js";
import { call, type Action, type Data } from "./services.js";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useEffect: (effect: () => void) => effect(),
}));

const project = { id: "view", configurations: {} };
const operation = {
  method: "turn/start",
  requestId: "original",
  target: { kind: "thread", threadId: "thread" },
} as const;

function fixture() {
  let connection = { connection: "ready", identity: { hostId: "host" } };
  const commandStatus = vi.fn(async (_owner: string, commandId: string) => ({
    commandId,
    admissionState: "notFound",
  }));
  const workbench = vi.fn<() => Promise<unknown>>(async () => ({}));
  const publish = vi.fn();
  const commands = createHostCommandLifecycle(
    {
      snapshot: () => connection,
      commandStatus,
      writable: () => true,
      workbench,
    } as unknown as HostClient,
    () => ({ hostProjectId: "execution" }),
    publish,
  );
  return {
    commands,
    commandStatus,
    workbench,
    publish,
    reconnect(hostId = "host") {
      connection = { connection: "ready", identity: { hostId } };
    },
  };
}

describe("Host command lifecycle", () => {
  it.each(["pending", "unknown"])(
    "retains the original execution owner for %s admission",
    async (admissionState) => {
      const { commands, commandStatus, workbench, reconnect } = fixture();
      const result = { admissionState, commandId: operation.requestId };
      if (admissionState === "pending") expect(() => settleHostCommand(result)).not.toThrow();
      expect(() => commands.admitTracked("host", "execution", result, operation)).toThrowError(
        expect.objectContaining({
          submissionUnknown: true,
          requestId: "original",
          outcome: { kind: "unconfirmed", operation },
        }),
      );
      reconnect();
      await commands.reconcile(project, "original", "current");
      expect(commandStatus).toHaveBeenCalledWith("execution", "original");
      expect(workbench).not.toHaveBeenCalled();
      reconnect("other");
      await commands.reconcile(project, "original", "current");
      expect(commandStatus).toHaveBeenLastCalledWith("current", "original");
      expect(workbench).toHaveBeenCalledOnce();
    },
  );

  it("rejects a changed request before publication", async () => {
    const { commands, commandStatus, publish } = fixture();
    commandStatus.mockResolvedValueOnce({ commandId: "other", admissionState: "accepted" });
    await expect(commands.reconcile(project, "original", "execution")).rejects.toThrow(
      "Host command identity changed",
    );
    expect(publish).not.toHaveBeenCalled();
    expect(commands.outcomes.size).toBe(0);
  });

  it.each(["command", "draft", "desktop"])(
    "discards a late %s read after same-host reconnect",
    async (stage) => {
      const { commands, commandStatus, workbench, publish, reconnect } = fixture();
      const draft = { options: { appendInstructions: "AREAL_TASK_DRAFT_V1\nTime zone: UTC" } };
      if (stage === "command")
        commandStatus.mockImplementationOnce(async () => {
          reconnect();
          return { commandId: "original", admissionState: "accepted" };
        });
      else
        workbench.mockImplementationOnce(async () => {
          reconnect();
          return {};
        });
      const target =
        stage === "draft" ? { ...project, configurations: { thread: draft } } : project;
      await expect(commands.reconcile(target, "original", "execution")).rejects.toThrow(
        "Host command read cancelled",
      );
      if (stage !== "command")
        expect(workbench).toHaveBeenCalledWith(
          stage === "draft" ? "tasks.read" : "desktop.command",
          expect.anything(),
        );
      expect(publish).not.toHaveBeenCalled();
      expect(commands.outcomes.size).toBe(0);
    },
  );

  it.each([{ accepted: false }, { status: "completed" }, { status: "failed" }])(
    "retains native evidence %j when a later lookup is empty",
    async (evidence) => {
      const { commands, workbench, publish } = fixture();
      const receipt = { operation, ...evidence };
      const expected = { outcomes: { original: receipt } };
      workbench.mockResolvedValueOnce(expected);
      await expect(commands.reconcile(project, "original", "execution")).resolves.toEqual(expected);
      await expect(commands.reconcile(project, "original", "execution")).resolves.toEqual(expected);
      expect(commands.outcomes.get(JSON.stringify(["host", "execution"]))).toEqual(
        expected.outcomes,
      );
      expect(publish).toHaveBeenCalledOnce();
    },
  );

  it("publishes a side close alongside the reconciled receipt in the same execution project", async () => {
    const { commands, commandStatus, publish } = fixture();
    commandStatus.mockResolvedValueOnce({ commandId: "original", admissionState: "accepted" });
    const { outcomes } = await commands.reconcile(project, "original", "execution");
    commands.closedSide([{ projectId: "view", threadId: "side", requestId: "close" }]);
    expect(commands.outcomes.get(JSON.stringify(["host", "execution"]))).toEqual({
      original: outcomes.original,
      close: {
        method: "areal/side/close",
        threadId: "side",
        accepted: true,
        cleanupConfirmed: true,
      },
    });
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

// 固定轨迹经过工具栏、Esc 监听与实际 Host 路由。只替换传输，不从停止回复推断轮次终态。
describe("Host stop receipts and manual retry", () => {
  async function stopRoute(
    failure?: string | { code: string; submissionUnknown: boolean },
    unavailable?: "Host" | "Core" | "write",
  ) {
    const threadId = "shared";
    const turnId = (n: number) => `turn-${n}`;
    const project: Data = { id: "P", pending: [], state: { queues: {} } };
    const thread = { id: threadId, turns: [{ id: turnId(0), status: "inProgress" }] };
    let admissionState = "unknown";
    const onStopError = vi.fn();
    const writes: { method: string; params: unknown; commandId?: string }[] = [];
    const identity = { connectionId: "c", gatewayGeneration: "g" };
    let disconnect: (() => void) | undefined;
    let release!: () => void;
    const reconnect = new Promise<void>((resolve) => {
      release = resolve;
    });
    let recovered = false;
    const services = createHostReadServices(undefined, {
      origin: "areal-ui://app",
      bootstrap: async () => {
        throw Error("Unexpected bootstrap");
      },
      transport: async ({ onClose }) => {
        if (disconnect && unavailable === "Host") await reconnect;
        disconnect = onClose;
        return {
          identity: {
            ...identity,
            hostId: "H",
            hostGeneration: "h",
            writeMethods:
              !recovered && unavailable === "write" ? [] : ["turn.stop", "command.read"],
          },
          transport: {
            close() {},
            async request(method) {
              if (method !== "shell.subscribe") return { closed: true };
              return {
                ...identity,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: "P",
                      workspace: "/P",
                      projectless: false,
                      state: !recovered && unavailable === "Core" ? "stopped" : "ready",
                      serviceGeneration: "core",
                      summaries: {
                        state: "fresh",
                        items: [{ id: threadId, desktop: { archived: false } }],
                      },
                      attention: { state: "unknown" },
                    },
                  ],
                  navigation: [],
                },
              };
            },
            async write(method, params, _context, commandId) {
              if (method === "command.read") {
                expect(params).toEqual({ commandId: writes[0].commandId });
                return {
                  method: "turn.stop",
                  commandId: writes[0].commandId,
                  admissionState,
                  threadId,
                };
              }
              writes.push({ method, params, commandId });
              if (writes.length === 1 && failure)
                throw Object.assign(
                  Error("Host refusal or lost response"),
                  typeof failure === "string" ? { code: failure } : failure,
                );
              if (writes.length === 1 && !unavailable) throw Error("response lost");
              return { admissionState: "accepted" };
            },
          },
        };
      },
    });
    onTestFinished(() => {
      release();
      disposeHostReadServices(services);
      releaseSettledStops(project.id, { id: threadId, turns: [] });
      vi.unstubAllGlobals();
    });
    await vi.waitFor(async () => expect((await services.snapshot()).projects).toHaveLength(1));
    if (unavailable === "Host") {
      if (!disconnect) throw Error("Host never connected");
      disconnect();
    }
    async function recover() {
      recovered = true;
      release();
      if (unavailable !== "Host") await services.workbench!.call("connectService", {});
      await vi.waitFor(async () =>
        expect((await services.snapshot()).projects[0].state.connected).toBe(true),
      );
    }
    const ids: string[] = [];
    const action: Action = (name, params) => {
      if (name === "stop") ids.push((params as { requestId: string }).requestId);
      return call(services, name, params);
    };
    function button(executionBlocked = false) {
      const running = thread.turns.at(-1);
      const stopping = turnStoppingSnapshot(project, threadId, running);
      const control = composerSubmitControl(
        { executionBlocked } as Parameters<typeof composerSubmitControl>[0],
        {
          running,
          stopping,
          queueEditor: {},
          emptyDraft: true,
          ordinary: true,
          draft: { api: {} },
          t: (id: string) => id,
          stop: () => void stopConversationTurn(action, project, thread).catch(onStopError),
        } as unknown as Parameters<typeof composerSubmitControl>[1],
        async () => {},
        async () => {},
      );
      const inner = control!.props.children;
      return (inner.type === "span" ? inner.props.children : inner).props;
    }
    function escape() {
      const pane = { getClientRects: () => [1], querySelector: () => null };
      const page = new EventTarget();
      vi.stubGlobal("window", page);
      vi.stubGlobal("document", { querySelectorAll: () => [] });
      vi.stubGlobal("Element", class {});
      function EscapeTarget() {
        useConversationEscape({
          pane: { current: pane as unknown as HTMLElement },
          project,
          thread,
          action,
          enabled: true,
        });
        return null;
      }
      renderToStaticMarkup(createElement(EscapeTarget));
      const event = Object.assign(new Event("keydown", { cancelable: true }), {
        key: "Escape",
        composedPath: () => [pane],
      });
      page.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }

    async function reconcile(state: string) {
      admissionState = state;
      const requestId = ids[0];
      await call(services, "reconcile", { projectId: project.id, requestId });
      project.outcomes = (await services.snapshot()).projects[0].outcomes;
      expect(project.outcomes[requestId].admissionState).toBe(state);
    }
    button().onClick();
    expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
    return {
      ids,
      writes,
      threadId,
      turnId,
      project,
      thread,
      action,
      button,
      escape,
      reconcile,
      recover,
      onStopError,
    };
  }

  it.each(["Host", "Core", "write"] as const)(
    "unlocks the original turn when %s is unavailable before dispatch",
    async (unavailable) => {
      const { action, project, thread, button, writes, ids, escape, recover } = await stopRoute(
        undefined,
        unavailable,
      );
      await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
        outcome: { kind: "noMutation" },
      });
      expect(writes).toHaveLength(0);
      await recover();
      expect(button()).toMatchObject({ disabled: false, "aria-busy": undefined });
      escape();
      await stopConversationTurn(action, project, thread);
      expect(ids).toHaveLength(2);
      expect(ids[1]).not.toBe(ids[0]);
      expect(writes).toEqual([
        {
          method: "turn.stop",
          commandId: ids[1],
          params: { threadId: thread.id, expectedTurnId: thread.turns[0].id },
        },
      ]);
    },
  );

  it.each([
    "TARGET_CHANGED",
    "INVALID_PARAMS",
    "TASK_CONTROL_REQUIRED",
    "CORE_INCOMPATIBLE",
    "CAPACITY_EXCEEDED",
    "CAPABILITY_UNAVAILABLE",
    "LIMIT_EXCEEDED",
  ])(
    "allows a fresh manual stop after a coded Host refusal (%s) on the running turn",
    async (code) => {
      const { action, project, thread, button, escape, writes, onStopError } =
        await stopRoute(code);
      await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
        code,
        outcome: { kind: "rejected" },
      });
      expect(onStopError).toHaveBeenCalledOnce();
      expect(button()).toMatchObject({ disabled: false, "aria-busy": undefined });
      escape();
      await stopConversationTurn(action, project, thread);
      expect(writes).toHaveLength(2);
      expect(writes[1].commandId).not.toBe(writes[0].commandId);
    },
  );

  it.each([
    undefined,
    "RESYNC_REQUIRED",
    "SUBMISSION_UNKNOWN",
    "FORBIDDEN",
    "RESOURCE_UNAVAILABLE",
    "CORE_CONNECTION_TIMEOUT",
    "SUBMISSION_PENDING",
    "RECONNECTING",
    "CLOUD_DISCONNECTED",
    "CLOUD_CONNECTION_CLOSED",
    "NEW_HOST_ERROR",
    { code: "TARGET_CHANGED", submissionUnknown: true },
    { code: "LOCAL_NOT_SENT", submissionUnknown: true },
  ])(
    "keeps a lost stop (%s) locked until its original receipt confirms rejection",
    async (failure) => {
      const { action, project, thread, threadId, ids, button, escape, writes, reconcile } =
        await stopRoute(failure);
      escape();
      await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
        submissionUnknown: true,
        requestId: ids[0],
      });
      const requestId = ids[0];
      for (const state of ["unknown", "pending", "notFound"]) {
        await reconcile(state);
        escape();
        expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
        expect(writes).toHaveLength(1);
      }
      await reconcile("rejected");
      expect(button()).toMatchObject({ disabled: false, "aria-busy": undefined });
      expect(
        recoveredOutcome(project, requestId, threadId, {
          method: "turn/interrupt",
          requestId,
          target: { kind: "thread", threadId },
        }),
      ).toMatchObject({ accepted: false });
      releaseSettledStops(project.id, thread, project.outcomes);
      project.outcomes = {};
      expect(button()).toMatchObject({ disabled: false, "aria-busy": undefined });
      escape();
      await stopConversationTurn(action, project, thread);
      expect(writes).toHaveLength(2);
      expect(writes[1].commandId).not.toBe(requestId);
      expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
    },
  );

  it.each(["button", "Escape"])(
    "dispatches a fresh turn.stop for B via %s after A loses its reply",
    async (source) => {
      const { action, project, thread, threadId, turnId, ids, button, escape, writes } =
        await stopRoute();
      escape();
      await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
        submissionUnknown: true,
      });
      expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
      thread.turns[0].status = "interrupted";
      project.state.queues[threadId] = { paused: true, pauseReason: "stopped" };
      project.pending = [{ method: "turn/interrupt", params: { threadId, turnId: turnId(0) } }];
      thread.turns.push({ id: turnId(1), status: "inProgress" });
      releaseSettledStops(project.id, thread);
      expect(button(true)).toMatchObject({ disabled: true, "aria-busy": undefined });
      expect(button()).toMatchObject({ disabled: false, "aria-busy": undefined });
      if (source === "button") button().onClick();
      else escape();
      expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
      await stopConversationTurn(action, project, thread);
      expect(button()).toMatchObject({ disabled: true, "aria-busy": true });
      expect(ids).toEqual([expect.any(String), expect.any(String)]);
      expect(writes).toEqual(
        [0, 1].map((n) => ({
          method: "turn.stop",
          params: { threadId, expectedTurnId: turnId(n) },
          commandId: ids[n],
        })),
      );
      expect(writes[0].commandId).not.toBe(writes[1].commandId);
    },
  );

  it("keeps a receipt-first Stop locked across UNKNOWN updates, remounts and second clicks before live turn T projects", async () => {
    const { action, project, thread, threadId, turnId, ids, escape, writes, reconcile } =
      await stopRoute("SUBMISSION_UNKNOWN");
    const targetTurnId = turnId(0);
    const draftKey = `areal-gui:draft:${project.id}:${threadId}`;
    // 模拟回执早于实时投影：live thread.turns 仍为空，仅有已受理的 pendingMessage 指向 turn T。
    thread.turns = [];
    setPendingMessage(draftKey, {
      text: "hello",
      files: [],
      previousUserIds: [],
      accepted: true,
      commandId: "send-cmd-1",
      turnId: targetTurnId,
    });
    onTestFinished(() => {
      setPendingMessage(draftKey);
      releaseSettledStops(project.id, { ...thread, turns: [] }, {});
    });

    const receiptFirstButton = () => {
      const running = thread.turns.find((t: Data) => t.status === "inProgress");
      const stopping = turnStoppingSnapshot(project, threadId, running);
      const control = composerSubmitControl(
        { executionBlocked: false } as Parameters<typeof composerSubmitControl>[0],
        {
          running,
          startingTurn: !running,
          stopping,
          queueEditor: {},
          emptyDraft: true,
          ordinary: true,
          draft: { api: {} },
          t: (id: string) => id,
          stop: () => void stopConversationTurn(action, project, thread).catch(() => {}),
        } as unknown as Parameters<typeof composerSubmitControl>[1],
        async () => {},
        async () => {},
      );
      const inner = control!.props.children;
      return (inner.type === "span" ? inner.props.children : inner).props;
    };

    // 首次点击 Stop（回执已返回 T 但实时投影仍为空），丢失回执进入 UNKNOWN。
    receiptFirstButton().onClick();
    await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
      submissionUnknown: true,
      requestId: ids[0],
    });
    const s1 = ids[0];
    expect(s1).toBeTruthy();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      method: "turn.stop",
      params: { threadId, expectedTurnId: targetTurnId },
      commandId: s1,
    });

    // 在 live thread.turns 仍为空期间发布 unknown/pending/notFound 更新并模拟两处 cleanup（useComposerSession 与 useConversationEscape 重挂），
    // 不得删掉 S1，且再次点击 Stop 或按 Esc 不得生成 S2。
    for (const state of ["unknown", "pending", "notFound"]) {
      await reconcile(state);
      releaseSettledStops(project.id, thread, project.outcomes);
      escape();
      expect(receiptFirstButton()).toMatchObject({ disabled: true, "aria-busy": true });
      receiptFirstButton().onClick();
      expect(writes).toHaveLength(1);
      expect(ids).toEqual([s1]);
    }

    // 实时投影追上 T(inProgress) 后，S1 仍保持唯一锁定。
    thread.turns = [{ id: targetTurnId, status: "inProgress" }];
    releaseSettledStops(project.id, thread, project.outcomes);
    expect(receiptFirstButton()).toMatchObject({ disabled: true, "aria-busy": true });
    expect(writes).toHaveLength(1);
    expect(ids).toEqual([s1]);

    // 收到原请求拒绝回执后才解锁，允许重新发起 S2。
    await reconcile("rejected");
    releaseSettledStops(project.id, thread, project.outcomes);
    project.outcomes = {};
    expect(receiptFirstButton()).toMatchObject({ disabled: false, "aria-busy": undefined });
    receiptFirstButton().onClick();
    await stopConversationTurn(action, project, thread).catch(() => {});
    expect(writes).toHaveLength(2);
    expect(writes[1].commandId).not.toBe(s1);
  });

  it("retains a recovered accepted turn Stop lock (no pendingMessage) across UNKNOWN updates, cleanup/remount, and projection T", async () => {
    const { action, project, thread, threadId, turnId, ids, escape, writes, reconcile } =
      await stopRoute("SUBMISSION_UNKNOWN");
    // 先清理 stopRoute 初始化时对 turnId(0) 预发的停止，确保测试从干净空投影 + 无 pendingMessage 状态起步。
    await stopConversationTurn(action, project, thread).catch(() => {});
    releaseSettledStops(
      project.id,
      { ...thread, turns: [{ id: turnId(0), status: "interrupted" }] },
      {},
    );
    writes.length = 0;
    ids.length = 0;
    project.outcomes = {};

    const targetTurnId = turnId(1);
    const draftKey = `areal-gui:draft:${project.id}:${threadId}`;
    // 模拟 send 返回 UNKNOWN 后清除了 pendingMessage，恢复对账确认已受理 T，但 live thread.turns 仍为空。
    setPendingMessage(draftKey);
    thread.turns = [];
    onTestFinished(() => {
      releaseSettledStops(
        project.id,
        { ...thread, turns: [{ id: targetTurnId, status: "interrupted" }] },
        {},
      );
    });

    // 恢复路径直接针对 T 发起 Stop S1（此时无 pendingMessage、实时投影仍为空）。
    await expect(stopSpecificTurn(action, project, thread, targetTurnId)).rejects.toMatchObject({
      submissionUnknown: true,
      requestId: ids[0],
    });
    const s1 = ids[0];
    expect(s1).toBeTruthy();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      method: "turn.stop",
      params: { threadId, expectedTurnId: targetTurnId },
      commandId: s1,
    });

    // 在 live thread.turns 仍为空期间发布 unknown/pending/notFound 更新并执行清理与 Esc 重挂：绝不得删掉 S1！
    for (const state of ["unknown", "pending", "notFound"]) {
      await reconcile(state);
      releaseSettledStops(project.id, thread, project.outcomes);
      escape();
      expect(turnStoppingSnapshot(project, threadId, undefined)).toBe(true);
      await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
        submissionUnknown: true,
        requestId: s1,
      });
      expect(writes).toHaveLength(1);
      expect(ids).toEqual([s1]);
    }

    // 实时投影追上 T(inProgress) 后再次点击 Stop / Esc：必须复用同一个 S1，全程只有 1 个 Stop 命令 ID。
    thread.turns = [{ id: targetTurnId, status: "inProgress" }];
    releaseSettledStops(project.id, thread, project.outcomes);
    expect(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(true);
    escape();
    await expect(stopConversationTurn(action, project, thread)).rejects.toMatchObject({
      submissionUnknown: true,
      requestId: s1,
    });
    expect(writes).toHaveLength(1);
    expect(ids).toEqual([s1]);

    // 收到原请求拒绝回执后才解锁。
    await reconcile("rejected");
    releaseSettledStops(project.id, thread, project.outcomes);
    project.outcomes = {};
    expect(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(false);
  });
});
