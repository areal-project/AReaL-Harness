import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { hostCommandOutcome } from "./host-snapshot.js";
import { connectWebSocket } from "../../packages/client/src/websocket.ts";

describe("hostCommandOutcome", () => {
  it("preserves result.error.message when admissionState is rejected", () => {
    const outcome = hostCommandOutcome(
      {
        commandId: "cmd-1",
        admissionState: "rejected",
        method: "session.send",
        threadId: "thread-1",
        error: {
          code: "COMMAND_CONFLICT",
          message: "Context compaction is currently running",
        },
      },
      "cmd-1",
    );
    expect(outcome).toMatchObject({
      admissionState: "rejected",
      accepted: false,
      status: "failed",
      message: "Context compaction is currently running",
      threadId: "thread-1",
    });
  });

  it("omits message when admissionState is not rejected or error message is missing", () => {
    const pending = hostCommandOutcome(
      {
        commandId: "cmd-2",
        admissionState: "pending",
        error: { message: "should not appear" },
      },
      "cmd-2",
    );
    expect(pending).not.toHaveProperty("message");

    const rejectedWithoutMessage = hostCommandOutcome(
      {
        commandId: "cmd-3",
        admissionState: "rejected",
        error: { code: "COMMAND_CONFLICT" },
      },
      "cmd-3",
    );
    expect(rejectedWithoutMessage).not.toHaveProperty("message");
  });
});

class FakeWebSocket {
  static OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Array<{ id: string; method: string; params: Record<string, unknown> }> = [];
  send(raw: string) {
    const frame = JSON.parse(raw) as {
      id: string;
      method: string;
      params: Record<string, unknown>;
    };
    this.sent.push(frame);
    if (frame.method === "hello") {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            version: 1,
            id: frame.id,
            result: {
              hostId: "host-1",
              generation: "gen-1",
              connectionId: "conn-1",
              gatewayGeneration: "gen-1",
              negotiatedCapabilities: ["gui-read-v1", "gui-write-v1"],
              writeMethods: ["manage.command", "desktop.command", "session.send"],
              writeLimits: {},
            },
          }),
        });
      });
    } else if (frame.method === "host.status") {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            version: 1,
            id: frame.id,
            result: {
              hostId: "host-1",
              generation: "gen-1",
              state: "ready",
              restartPending: false,
              stopIntent: false,
              capabilities: [],
              projects: [],
            },
          }),
        });
      });
    }
  }
  close() {
    this.readyState = 3;
  }
}

async function openMockTransport() {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const socket = new FakeWebSocket();
  const controller = new AbortController();
  const connectionPromise = connectWebSocket(
    {
      origin: "areal-ui://app",
      writes: true,
      bootstrap: async () => ({
        version: 1,
        origin: "areal-ui://app",
        hostId: "host-1",
        generation: "gen-1",
        ticket: "ticket-1",
        websocketUrl: "ws://127.0.0.1:9999",
        expiresAt: Date.now() + 60_000,
      }),
    },
    () => true,
    controller.signal,
    () => {},
    () => {},
    () => {
      queueMicrotask(() => socket.onopen?.());
      return socket as unknown as WebSocket;
    },
  );
  const connected = await connectionPromise;
  return { transport: connected.transport, controller };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("connectWebSocket write timeouts", () => {
  it.each([
    {
      label: "manage.command contextCompact",
      method: "manage.command",
      params: { projectId: "p1", threadId: "t1", operation: "contextCompact" },
    },
    {
      label: "desktop.command manage contextCompact",
      method: "desktop.command",
      params: {
        command: "manage",
        request: { projectId: "p1", threadId: "t1", operation: "contextCompact" },
      },
    },
  ])("uses a 65s timeout for $label", async ({ method, params }) => {
    vi.useFakeTimers();
    const { transport, controller } = await openMockTransport();
    let settled: Error | undefined;
    const pendingWrite = transport.write(method, params, null, "cmd-compact").catch((cause) => {
      settled = cause as Error;
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(34_999);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await pendingWrite;
    expect(settled).toMatchObject({ clientCode: "TIMEOUT" });
    controller.abort();
  });

  it("keeps the 30s timeout for normal write requests", async () => {
    vi.useFakeTimers();
    const { transport, controller } = await openMockTransport();
    let settled: Error | undefined;
    const pendingWrite = transport
      .write(
        "session.send",
        { threadId: "t1", text: "hello" },
        { projectId: "p1", serviceGeneration: "sg-1" },
        "cmd-send",
      )
      .catch((cause) => {
        settled = cause as Error;
      });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await pendingWrite;
    expect(settled).toMatchObject({ clientCode: "TIMEOUT" });
    controller.abort();
  });
});
