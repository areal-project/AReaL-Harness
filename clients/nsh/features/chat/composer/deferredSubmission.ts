import type {
  RemoteDeferredReceipt,
  RemoteSessionSendDeferredParams,
} from "../../../../client-ts/generated/host-protocol";
import type { DeferredCommands } from "../types";

export type DeferredIdentity = {
  commandId: string;
  projectId: string;
  executionProjectId: string;
  threadId: string;
  connectionId: string;
  storedAtMs?: number;
  receiptSequence?: number;
  cancelRequested?: boolean;
};
export type Preparation = {
  unknown: boolean;
  cancelling: boolean;
  storedAtMs?: number;
  receiptSequence: number;
  cancelRequested: boolean;
};
export type Outcome = { kind: "accepted"; turnId?: string } | { kind: "cancelled" } | { kind: "rejected"; code: string };

// 命令只在新提交时写一次。推送、查询和取消共享同一个落盘时间与序号，重启只查原命令。
export function trackDeferred(
  commands: DeferredCommands,
  original: DeferredIdentity,
  publish: (state: Preparation) => void,
  settle: (result: Outcome) => void,
  send?: RemoteSessionSendDeferredParams,
) {
  const { projectId, commandId, threadId, executionProjectId } = original;
  const target = { threadId, executionProjectId };
  let sequence = original.receiptSequence ?? -1,
    storedAtMs = original.storedAtMs;
  let cancelRequested = !!original.cancelRequested,
    cancelling = false,
    unknown = !send;
  let done = false,
    reading = false,
    readQueued = false,
    delay = 350;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unwatch = commands.watch(commandId, target, receive);
  function stop() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unwatch();
  }
  function finish(outcome: Outcome) {
    if (done) return;
    stop();
    settle(outcome);
  }
  function poll() {
    if (!done && !reading && timer === undefined) timer = setTimeout(() => void read(), delay);
  }
  function pending(unconfirmed: boolean) {
    if (done) return;
    unknown = unconfirmed;
    publish({
      unknown,
      storedAtMs,
      receiptSequence: sequence,
      cancelling: cancelling || cancelRequested,
      cancelRequested,
    });
    poll();
  }
  function receive(r: RemoteDeferredReceipt) {
    if (done) return;
    if (storedAtMs !== undefined && storedAtMs !== r.storedAtMs) return pending(true);
    if (r.receiptSequence < sequence) return poll();
    storedAtMs = r.storedAtMs;
    sequence = r.receiptSequence;
    cancelRequested ||= !!r.cancelRequested;
    switch (r.preparationPhase) {
      case "accepted":
        return finish({ kind: "accepted", turnId: "turnId" in r ? r.turnId : undefined });
      case "cancelled":
        return finish({ kind: r.preparationPhase });
      case "rejected":
        return finish({ kind: "rejected", code: r.error.code });
      default:
        pending(r.preparationPhase === "unknown");
    }
  }
  async function read() {
    if (done) return;
    if (reading) {
      readQueued = true;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    reading = true;
    try {
      const r = await commands.read(projectId, commandId, target);
      if (done) return;
      delay = Math.min(delay * 2, 3000);
      if ("admissionState" in r) {
        if (
          storedAtMs === undefined &&
          r.admissionState === "notFound" &&
          r.submissionUnknown === false &&
          commands.connectionId !== original.connectionId
        )
          finish({ kind: "rejected", code: "LOCAL_NOT_SENT" });
        else pending(true);
      } else receive(r);
    } catch {
      delay = Math.min(delay * 2, 10000);
      pending(true);
    } finally {
      reading = false;
      if (readQueued) {
        readQueued = false;
        void read();
      } else poll();
    }
  }
  async function cancel() {
    if (done || cancelling || cancelRequested || storedAtMs === undefined) return;
    cancelling = true;
    pending(unknown);
    try {
      const r = await commands.cancel(projectId, commandId, target);
      if (done) return;
      cancelling = false;
      if (r.receiptSequence >= sequence) {
        sequence = r.receiptSequence;
        if (r.outcome === "cancelled") return finish({ kind: "cancelled" });
        cancelRequested = true;
        pending(r.outcome === "unknown");
      } else pending(unknown);
      void read();
    } catch {
      cancelling = false;
      pending(true);
    }
  }
  if (send) {
    void commands.send(projectId, commandId, send).then(receive, (error: unknown) => {
      if (done || storedAtMs !== undefined) return;
      const e = error as
        { submissionUnknown?: boolean; code?: string; commandId?: string } | undefined;
      if (
        (e?.commandId === undefined || e.commandId === commandId) &&
        (e?.submissionUnknown === false ||
          (e?.submissionUnknown !== true &&
            [
              "LOCAL_NOT_SENT",
              "TARGET_CHANGED",
              "CORE_INCOMPATIBLE",
              "EXPIRED",
              "FORBIDDEN",
              "CAPABILITY_UNAVAILABLE",
              "INVALID_PARAMS",
            ].includes(e?.code ?? "")))
      )
        finish({ kind: "rejected", code: e?.code ?? "LOCAL_NOT_SENT" });
      else pending(true);
    });
  } else {
    pending(true);
    void read();
  }
  return { read, cancel, stop };
}
