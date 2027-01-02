import type { RemoteDeferredReceipt, RemoteSessionSendDeferredParams } from "../../../../client-ts/generated/host-protocol";
import {
  deferredRow, nextReceiptDelay, reduceDeferred, type DeferredIdentity, type DeferredOutcome, type DeferredRow,
} from "../../../../client-ts/src/composer-session/index.ts";
import type { DeferredCommands } from "../types";

export type { DeferredIdentity };
export type Preparation = {
  unknown: boolean;
  cancelling: boolean;
  storedAtMs?: number;
  receiptSequence: number;
  cancelRequested: boolean;
  slow: boolean;
};

export function preparation(row: DeferredRow): Preparation {
  const { storedAtMs, receiptSequence = -1, cancelRequested = false } = row.original;
  return { unknown: row.phase === "unknown", slow: row.slow, storedAtMs, receiptSequence,
    cancelRequested, cancelling: row.cancelling || cancelRequested };
}

// The only write is the initial submission. Every subsequent wake reads its original command.
export function trackDeferred<T extends DeferredIdentity>(
  commands: DeferredCommands,
  original: T,
  publish: (state: Preparation, row: DeferredRow<T>) => void,
  settle: (result: DeferredOutcome, row: DeferredRow<T>) => void,
  send?: RemoteSessionSendDeferredParams,
  initial = deferredRow(original, 0, !send),
) {
  const { projectId, commandId, threadId, executionProjectId } = original;
  const target = { threadId, executionProjectId };
  let row = initial;
  let done = false, reading = false, readQueued = false, delay = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warning: ReturnType<typeof setTimeout> | undefined;
  const unwatch = commands.watch(commandId, target, receive);
  function stop() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearTimeout(warning);
    unwatch();
  }
  function poll() {
    if (!done && !reading && timer === undefined) timer = setTimeout(() => void read(), delay);
  }
  function apply(event: Parameters<typeof reduceDeferred>[1]) {
    if (done) return;
    const previous = row;
    row = reduceDeferred(row, event);
    if (row.outcome) {
      stop();
      settle(row.outcome, row);
      return;
    }
    if (row.phase !== "unknown") {
      clearTimeout(warning);
      warning = undefined;
    } else if (warning === undefined && !row.slow) {
      warning = setTimeout(() => apply({ kind: "slow" }), 1001);
      if (previous.phase !== "unknown") {
        console.warn("composer.deferred", row.uncertain, event.kind);
        clearTimeout(timer);
        timer = undefined;
        delay = 0;
      }
    }
    if (row !== previous) publish(preparation(row), row);
    if (event.kind !== "send") poll();
  }
  function receive(receipt: RemoteDeferredReceipt) {
    apply({ kind: "receipt", receipt });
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
      if ("admissionState" in r) {
        if (row.original.storedAtMs === undefined && r.commandId === commandId &&
            r.admissionState === "notFound" && r.submissionUnknown === false &&
            commands.connectionId !== original.connectionId)
          apply({ kind: "rejected", code: "LOCAL_NOT_SENT" });
        else apply({ kind: "uncertain" });
      } else receive(r);
    } catch {
      apply({ kind: "uncertain" });
    } finally {
      reading = false;
      delay = nextReceiptDelay(delay);
      if (readQueued) {
        readQueued = false;
        void read();
      } else poll();
    }
  }
  async function cancel() {
    if (done || preparation(row).cancelling || row.original.storedAtMs === undefined) return;
    apply({ kind: "cancel" });
    try {
      const r = await commands.cancel(projectId, commandId, target);
      if (done) return;
      apply({ kind: "cancelResult", sequence: r.receiptSequence, outcome: r.outcome });
      void read();
    } catch {
      apply({ kind: "uncertain" });
    }
  }
  if (send) {
    apply({ kind: "send" });
    void commands.send(projectId, commandId, send).then(receive, (error: unknown) => {
      if (done || row.original.storedAtMs !== undefined) return;
      const e = error as { submissionUnknown?: boolean; code?: string; commandId?: string } | undefined;
      if ((e?.commandId === undefined || e.commandId === commandId) &&
          (e?.submissionUnknown === false || (e?.submissionUnknown !== true &&
            ["LOCAL_NOT_SENT", "TARGET_CHANGED", "CORE_INCOMPATIBLE", "EXPIRED", "FORBIDDEN",
              "CAPABILITY_UNAVAILABLE", "INVALID_PARAMS"].includes(e?.code ?? ""))))
        apply({ kind: "rejected", code: e?.code ?? "LOCAL_NOT_SENT" });
      else apply({ kind: "uncertain" });
    });
  } else {
    if (row.phase === "unknown") apply({ kind: "uncertain" });
    void read();
  }
  return { read, cancel, stop };
}
