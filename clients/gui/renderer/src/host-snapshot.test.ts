import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient, ShellRead } from "@areal/client";
import { createHostSnapshotProjector, hostCommandOutcome } from "./host-snapshot.js";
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

describe("createHostSnapshotProjector sidebar zero-fanout invariants", () => {
  function makeFixture() {
    const client = {
      snapshot: () => ({
        connection: "ready",
        identity: {
          hostId: "host-1",
          hostGeneration: "gen-1",
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
          preferredSourceId: "src-1",
        },
      }),
      readsSnapshot: () => ({
        shell: { state: "loading" },
        session: { state: "fresh" },
        sessionTarget: undefined,
      }),
    } as unknown as HostClient;
    const projector = createHostSnapshotProjector(
      client,
      undefined,
      { origin: "areal-ui://app", preferredSourceId: "src-1", bootstrap: async () => ({}) },
      new Map(),
      new Map(),
      new Map(),
      new Map(),
    );
    return { projector };
  }

  const baseNav = {
    sourceId: "src-1",
    state: "available" as const,
    bindings: [
      { projectId: "host-active", alias: "p-active", owned: true },
      { projectId: "host-hibernated", alias: "p-hibernated", owned: true },
      { projectId: "host-parent", alias: "p-parent", owned: true },
      { projectId: "host-child", alias: "p-child", owned: true },
    ],
    projects: {},
    threads: {},
    projectOrder: ["p-active", "p-hibernated", "p-parent"],
    sections: [],
    sidebarThreadOrder: [],
    sidebarRevision: 1,
    preferences: {},
    settings: {},
  };

  it("keeps cachedLibrary referentially stable with untouched hibernated projects and invalidates on same-length summary array replacement", () => {
    const { projector } = makeFixture();
    const activeProject = {
      projectId: "host-active",
      workspace: "/ws/active",
      projectless: false,
      state: "ready",
      serviceGeneration: "sg-1",
      summaries: { state: "fresh", items: [{ id: "t-1", preview: "Active" }] },
      attention: { state: "fresh", count: 0 },
    };
    const hibernatedProject = {
      projectId: "host-hibernated",
      workspace: "/ws/hibernated",
      projectless: false,
      state: "stopped",
      summaries: { state: "cached", items: [{ id: "h-1", preview: "Old Hibernated" }] },
      attention: { state: "cached", count: 0 },
    };
    const shell = {
      subscriptionId: "sub-1",
      sequence: 0,
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      snapshot: {
        projects: [activeProject, hibernatedProject],
        navigation: [baseNav],
      },
    } as unknown as ShellRead;

    const session = {
      projectId: "host-active",
      threadId: "t-1",
      serviceGeneration: "sg-1",
      sequence: 1,
    };

    const first = projector(
      shell,
      true,
      session as never,
      {
        thread: { id: "t-1", turns: [{ id: "turn-1", items: [{ id: "a1", text: "delta-1" }] }] },
      } as never,
      { watched: new Map(), tasks: new Map(), historyVersion: 1, commandOutcomes: new Map() },
    );
    // 流式 delta 更新 active 会话，休眠项目未变：library 引用必须保持完全稳定！
    const second = projector(
      shell,
      true,
      { ...session, sequence: 2 } as never,
      {
        thread: { id: "t-1", turns: [{ id: "turn-1", items: [{ id: "a1", text: "delta-2" }] }] },
      } as never,
      { watched: new Map(), tasks: new Map(), historyVersion: 2, commandOutcomes: new Map() },
    );
    expect(second.snapshot.library).toBe(first.snapshot.library);

    // 休眠项目 summaries 被等长新数组替换：Object.is 检测到替换并失效 cachedLibrary。
    const replacedHibernated = {
      ...hibernatedProject,
      summaries: { state: "cached", items: [{ id: "h-1", preview: "Updated Hibernated" }] },
    };
    const shellReplaced = {
      ...shell,
      snapshot: {
        projects: [activeProject, replacedHibernated],
        navigation: [baseNav],
      },
    } as unknown as ShellRead;
    const third = projector(
      shellReplaced,
      true,
      { ...session, sequence: 3 } as never,
      {
        thread: { id: "t-1", turns: [{ id: "turn-1", items: [{ id: "a1", text: "delta-3" }] }] },
      } as never,
      { watched: new Map(), tasks: new Map(), historyVersion: 3, commandOutcomes: new Map() },
    );
    expect(third.snapshot.library).not.toBe(second.snapshot.library);
    expect(
      third.snapshot.library?.projects?.["p-hibernated"]?.navigationSummaries?.[0]?.preview,
    ).toBe("Updated Hibernated");
  });

  it("reuses folded logical project summaries during streaming and preserves pre-fold hasUnknownMemberSummaries", () => {
    const { projector } = makeFixture();
    const parentProject = {
      projectId: "host-parent",
      workspace: "/ws/parent",
      projectless: false,
      state: "ready",
      serviceGeneration: "sg-p",
      summaries: { state: "fresh", items: [{ id: "p-t1", preview: "Parent thread" }] },
      attention: { state: "fresh", count: 0 },
    };
    const unknownChildProject = {
      projectId: "host-child",
      logicalProjectId: "host-parent",
      workspace: "/ws/child-wt",
      projectless: false,
      state: "stopped",
      summaries: { state: "unknown", items: [] },
      attention: { state: "unknown", count: 0 },
    };
    const shell = {
      subscriptionId: "sub-2",
      sequence: 0,
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      snapshot: {
        projects: [parentProject, unknownChildProject],
        navigation: [baseNav],
      },
    } as unknown as ShellRead;

    const session = {
      projectId: "host-parent",
      threadId: "p-t1",
      serviceGeneration: "sg-p",
      sequence: 1,
    };

    const first = projector(
      shell,
      true,
      session as never,
      {
        thread: { id: "p-t1", turns: [{ id: "turn-1", items: [{ id: "a1", text: "stream-1" }] }] },
      } as never,
      { watched: new Map(), tasks: new Map(), historyVersion: 1, commandOutcomes: new Map() },
    );
    const second = projector(
      shell,
      true,
      { ...session, sequence: 2 } as never,
      {
        thread: { id: "p-t1", turns: [{ id: "turn-1", items: [{ id: "a1", text: "stream-2" }] }] },
      } as never,
      { watched: new Map(), tasks: new Map(), historyVersion: 2, commandOutcomes: new Map() },
    );

    const folded1 = first.snapshot.projects.find((p) => p.id === "p-parent");
    const folded2 = second.snapshot.projects.find((p) => p.id === "p-parent");
    expect(folded1).toBeDefined();
    expect(folded2).toBeDefined();
    // 成员 summaries 未变，折叠逻辑项目必须复用 summaries 数组引用，且 library 也保持稳定！
    expect(folded2?.summaries).toBe(folded1?.summaries);
    expect(second.snapshot.library).toBe(first.snapshot.library);
    // 聚合 freshness 为 cached，但折叠前捕获的 hasUnknownMemberSummaries 必须为 true！
    expect(folded1?.summariesFreshness).toBe("cached");
    expect(folded1?.hasUnknownMemberSummaries).toBe(true);
    // 网页端与桌面端一致暴露当前 ready 连接 ID，断连后可本地释放旧 Side Chat 标签。
    expect(first.snapshot.sideConnectionId).toBe("conn-1");
  });
});
