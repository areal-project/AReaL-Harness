import { describe, expect, it, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { createHostCommandLifecycle, settleHostCommand } from "./host-command-lifecycle.js";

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
