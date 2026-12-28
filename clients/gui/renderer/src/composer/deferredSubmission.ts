import { hasDefiniteSubmission, hasUnknownSubmission } from "@areal/client";
import type {
  RemoteDeferredReceipt,
  RemoteSessionSendDeferredParams,
} from "@areal/client/protocol";
import type { ComposerProps } from "./types.js";
import type { Attachment } from "../services.js";
import { scheduleDelayedTask } from "../lib/scheduleIdle.js";
import { updateDraft } from "./outbox.js";

export type FrozenSend = NonNullable<ComposerProps["deferred"]> & {
  delta: Pick<
    RemoteSessionSendDeferredParams,
    "expectedConfigRevision" | "options" | "parameters" | "model"
  >;
  draftRevision: number;
  accepted: () => void;
};
export type Preparation = { unknown: boolean; cancel?: () => void; error?: unknown };
export class SendCancelled extends Error {}

// 写操作只发一次。推送、查询和取消可以乱序到达，取消请求本身不证明已取消。
export function sendDeferred(
  key: string,
  draftId: string,
  commandId: string,
  threadId: string,
  frozen: FrozenSend,
  text: string,
  files: Attachment[],
) {
  const { commands, projectId, executionProjectId, draftRevision, delta } = frozen;
  const target = { threadId, executionProjectId };
  const attachments = files.map(({ type, url, name, mimeType }) => ({
    type,
    url,
    ...(name !== undefined ? { name } : {}),
    ...(mimeType ? { mimeType } : {}),
  }));
  return new Promise<{ turnId: string } | { queued: true; queueItemId: string }>(
    (resolve, reject) => {
      let sequence = -1,
        storedAt: number | undefined,
        done = false,
        cancelling = false,
        reading = false,
        delay = 350;
      let stopTimer: (() => void) | undefined;
      const unwatch = commands.watch(commandId, target, receive);
      function finish() {
        done = true;
        stopTimer?.();
        unwatch();
      }
      function pending(unknown: boolean, error?: unknown) {
        if (done) return;
        updateDraft(key, draftId, {
          status: "active",
          preparation: {
            unknown,
            error,
            cancel: !cancelling && storedAt !== undefined ? cancel : undefined,
          },
        });
        if (!reading && !stopTimer)
          stopTimer = scheduleDelayedTask(() => {
            stopTimer = undefined;
            void read();
          }, delay);
      }
      function receive(result: RemoteDeferredReceipt) {
        if (done) return;
        if (
          result.receiptSequence < sequence ||
          (storedAt !== undefined && result.storedAtMs !== storedAt)
        )
          return pending(true);
        sequence = result.receiptSequence;
        storedAt = result.storedAtMs;
        if (result.cancelRequested) cancelling = true;
        switch (result.preparationPhase) {
          case "accepted":
            finish();
            frozen.accepted();
            resolve(
              "turnId" in result
                ? { turnId: result.turnId }
                : { queued: true, queueItemId: result.queueItemId },
            );
            return;
          case "cancelled":
            finish();
            reject(new SendCancelled());
            return;
          case "rejected": {
            finish();
            const { code, detail, diagnosticId, coreCode } = result.error;
            reject({ code, detail, diagnosticId, coreCode });
            return;
          }
          default:
            pending(result.preparationPhase === "unknown");
        }
      }
      async function read() {
        if (done || reading) return;
        reading = true;
        try {
          const result = await commands.read(projectId, commandId, target);
          reading = false;
          delay = Math.min(3000, delay * 2);
          receive(result);
        } catch (error) {
          reading = false;
          delay = Math.min(10000, delay * 2);
          pending(true, error);
        }
      }
      async function cancel() {
        if (cancelling || done) return;
        cancelling = true;
        pending(false);
        try {
          const result = await commands.cancel(projectId, commandId, target);
          if (done || result.receiptSequence < sequence) return;
          sequence = result.receiptSequence;
          if (result.outcome === "cancelled") {
            finish();
            reject(new SendCancelled());
            return;
          }
          pending(result.outcome === "unknown");
          void read();
        } catch (error) {
          cancelling = false;
          pending(true, error);
        }
      }
      void commands
        .send(projectId, commandId, {
          ...target,
          draftRevision,
          ...delta,
          text,
          ...(attachments.length ? { attachments } : {}),
        })
        .then(receive, (error: unknown) => {
          if (done) return;
          const failure = error as { code?: string };
          if (
            storedAt === undefined &&
            (hasDefiniteSubmission(error) ||
              (!hasUnknownSubmission(error) &&
                [
                  "EXPIRED",
                  "TARGET_CHANGED",
                  "FORBIDDEN",
                  "CAPABILITY_UNAVAILABLE",
                  "INVALID_PARAMS",
                ].includes(failure?.code ?? "")))
          ) {
            finish();
            reject(error);
          } else pending(true, error);
        });
    },
  );
}
