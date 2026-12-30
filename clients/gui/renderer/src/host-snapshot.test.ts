import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { HostClient, type ShellProject, type ShellRead } from "@areal/client";
import { createHostSnapshotProjector, hostCommandOutcome } from "./host-snapshot.js";
import { refreshModelCatalogs } from "./host-auxiliary-reads.js";
import { admitHostCommand } from "./host-command-lifecycle.js";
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
              writeMethods: ["manage.command", "desktop.command", "session.send", "session.create"],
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
  return { transport: connected.transport, controller, socket, connected };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("connectWebSocket write timeouts", () => {
  it.each(["closed", "throw", "timeout", "disconnect"])(
    "preserves session.create dispatch evidence through admission (%s)",
    async (failure) => {
      vi.useFakeTimers();
      const { socket, connected, controller } = await openMockTransport();
      const client = new HostClient({
        origin: "areal-ui://app",
        writes: true,
        bootstrap: async () => {
          throw new Error("Unexpected bootstrap");
        },
        transport: async () => ({
          ...connected,
          transport: {
            ...connected.transport,
            request: async () => ({
              connectionId: "conn-1",
              gatewayGeneration: "gen-1",
              subscriptionId: "shell",
              sequence: 0,
              snapshot: {
                navigation: [],
                projects: [
                  {
                    projectId: "p1",
                    workspace: "/p1",
                    projectless: false,
                    state: "ready",
                    serviceGeneration: "sg-1",
                    summaries: { state: "fresh", items: [] },
                    attention: { state: "unknown" },
                  },
                ],
              },
            }),
          },
        }),
      });
      try {
        await client.retry();
        expect(client.readsSnapshot().shell.state).toBe("fresh");
        if (failure === "closed") socket.close();
        if (failure === "throw")
          vi.spyOn(socket, "send").mockImplementationOnce(() => {
            throw new Error("offline");
          });
        const create = client.command("session.create", "p1", {}, "create-1");
        if (failure === "closed" || failure === "throw") {
          await expect(create).rejects.toMatchObject({
            submissionUnknown: false,
            clientCode: "DISCONNECTED",
            transportError: failure === "closed" ? "Connection unavailable" : "Host send failed",
          });
          expect(socket.sent.some((frame) => frame.method === "session.create")).toBe(false);
          return;
        }
        const settled = vi.fn();
        void create.then(settled);
        if (failure === "timeout") {
          await vi.advanceTimersByTimeAsync(44_999);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledOnce();
        } else socket.onclose?.();
        const result = await create;
        expect(() => admitHostCommand(result)).toThrow(
          expect.objectContaining({
            requestId: "create-1",
            submissionUnknown: true,
            clientCode: failure === "timeout" ? "TIMEOUT" : "DISCONNECTED",
            transportError: failure === "timeout" ? "Host command timed out" : "Host disconnected",
          }),
        );
      } finally {
        client.close();
        controller.abort();
      }
    },
  );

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
      { origin: "areal-ui://app", bootstrap: async () => ({}) },
      new Map(),
      new Map(),
      new Map(),
      new Map(),
    );
    return { projector };
  }

  it("waits for desktop recovery even when the socket has a fresh shell", () => {
    const { projector } = makeFixture();
    const options = {
      watched: new Map(),
      tasks: new Map(),
      historyVersion: 1,
      commandOutcomes: new Map(),
    };
    const shell = { snapshot: { projects: [], navigation: [] } } as unknown as ShellRead;
    const { snapshot } = projector(shell, true, undefined, undefined, options);
    expect(snapshot.connection?.state).toBe("ready");
    const connection = {
      state: "unavailable" as const,
      code: "migrationPending",
      message: "source import required",
    };
    for (const desktopConnection of [
      { ...connection, recovery: "reconnect" as const },
      { state: "connecting" as const, stage: "host" },
      { state: "ready" as const },
    ]) {
      expect(
        projector(shell, true, undefined, undefined, {
          ...options,
          desktopSnapshot: { ...snapshot, connection: desktopConnection },
        }).snapshot.connection,
      ).toEqual(desktopConnection);
    }
  });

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

  it("fences g1 catalog features and profiles immediately on g2 shell update even while priority slot is occupied", async () => {
    const allTrueFeatures = {
      conversation: true,
      promptPrediction: true,
      ordinaryTurnSubmit: true,
      editLastMessage: true,
      permissionPresets: true,
      permissionFullAccess: true,
      forkPreview: true,
      sideExecutableV2: true,
      sidePreview: true,
      sideWorkspaceRead: true,
      goals: true,
      tasks: true,
      processes: true,
      executions: true,
    };
    const allFalseFeatures = Object.fromEntries(
      Object.keys(allTrueFeatures).map((k) => [k, false]),
    );
    const pending = new Map<string, (value: unknown) => void>();
    const dispatches: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const client = {
      snapshot: () => ({
        connection: "ready",
        identity: {
          hostId: "host-1",
          hostGeneration: "gen-1",
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
        },
      }),
      readsSnapshot: () => ({
        shell: { state: "fresh" },
        session: { state: "fresh" },
        sessionTarget: undefined,
      }),
      query: vi.fn((_method: string, projectId: string) => {
        dispatches.push(projectId);
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        return new Promise((resolve) => {
          pending.set(projectId, (value) => {
            inFlight--;
            resolve(value);
          });
        });
      }),
    } as unknown as HostClient;

    const catalogs = new Map<
      string,
      { identity: string; scope?: string; connectionId?: string; value?: Record<string, unknown> }
    >();
    const projector = createHostSnapshotProjector(
      client,
      undefined,
      { origin: "areal-ui://app", bootstrap: async () => ({}) },
      new Map(),
      new Map(),
      new Map(),
      catalogs,
      new Map(),
    );

    const makeProjects = (p15Gen: string): ShellProject[] =>
      Array.from({ length: 16 }, (_, i) => ({
        projectId: `p${i}`,
        workspace: `/tmp/p${i}`,
        state: "ready",
        serviceGeneration: i === 15 ? p15Gen : "g1",
        summaries: { items: [], freshness: "fresh" },
      })) as unknown as ShellProject[];

    const makeShell = (projects: ShellProject[]): ShellRead =>
      ({
        connectionId: "conn-1",
        gatewayGeneration: "gw-1",
        snapshot: {
          projects,
          navigation: [
            {
              sourceId: "src-1",
              state: "available",
              bindings: projects.map((p) => ({
                projectId: p.projectId,
                alias: p.projectId,
                owned: true,
              })),
              projects: {},
              threads: {},
              projectOrder: projects.map((p) => p.projectId),
              sections: [],
              sidebarThreadOrder: [],
              sidebarRevision: 1,
              preferences: {},
              settings: {},
            },
          ],
        },
      }) as unknown as ShellRead;

    let projects = makeProjects("g1");
    let activeProjectId = "p15";
    const refresh = () =>
      refreshModelCatalogs(client, projects, catalogs, refresh, undefined, activeProjectId);

    // 1. Occupy p0/p1 (2 background slots) by starting without active first, then select p15 to resolve g1 on priority slot.
    refreshModelCatalogs(client, projects, catalogs, refresh, undefined, undefined);
    expect(dispatches).toEqual(["p0", "p1"]);
    expect(inFlight).toBe(2);

    refresh();
    expect(dispatches).toEqual(["p0", "p1", "p15"]);
    expect(peakInFlight).toBe(3);

    pending.get("p15")?.({
      models: [{ providerId: "fixture", modelId: "m-g1" }],
      profiles: [{ id: "old-profile", revision: "r1" }],
      features: allTrueFeatures,
    });
    await vi.waitFor(() => expect(catalogs.get("p15")?.value?.features).toEqual(allTrueFeatures));

    // Verify g1 snapshot shows g1 features & profile.
    const snapG1 = projector(makeShell(projects), true, undefined, undefined, {
      watched: new Map(),
      tasks: new Map(),
      historyVersion: 1,
      commandOutcomes: new Map(),
    });
    const p15G1 = snapG1.snapshot.projects.find((p) => p.id === "p15");
    expect(p15G1?.core?.features).toEqual(allTrueFeatures);
    expect(p15G1?.profiles).toEqual([{ id: "old-profile", revision: "r1" }]);

    // 2. Sweep p2..p14 so p2 occupies the single priority slot.
    for (let i = 2; i <= 14; i++) {
      activeProjectId = `p${i}`;
      refresh();
    }
    expect(dispatches).toEqual(["p0", "p1", "p15", "p2"]);
    expect(peakInFlight).toBe(3);

    // 3. Select p15 again and advance its shell generation to g2 while p2 still holds the priority slot.
    activeProjectId = "p15";
    projects = makeProjects("g2");

    // Very first projected g2 snapshot BEFORE refreshModelCatalogs even runs MUST NOT expose g1 features or old profile.
    const firstSnapG2 = projector(makeShell(projects), true, undefined, undefined, {
      watched: new Map(),
      tasks: new Map(),
      historyVersion: 2,
      commandOutcomes: new Map(),
    });
    const firstP15G2 = firstSnapG2.snapshot.projects.find((p) => p.id === "p15");
    expect(firstP15G2?.core?.serviceGeneration).toBe("g2");
    expect(firstP15G2?.core?.features).toBeUndefined();
    expect(firstP15G2?.profiles).toEqual([]);
    expect(firstP15G2?.models).toEqual([{ providerId: "fixture", modelId: "m-g1" }]);

    // Running refreshModelCatalogs while p2 holds the priority slot MUST also strip cached g1 features/profiles immediately.
    refresh();
    expect(dispatches).toEqual(["p0", "p1", "p15", "p2"]);
    expect(catalogs.get("p15")?.value?.features).toBeUndefined();
    expect(catalogs.get("p15")?.value?.profiles).toBeUndefined();
    expect(catalogs.get("p15")?.value?.models).toEqual([
      { providerId: "fixture", modelId: "m-g1" },
    ]);
    expect(peakInFlight).toBe(3);

    // 4. Releasing p2 dispatches p15 (g2) next, keeps peak concurrency at 3, and installs g2 false capabilities.
    pending.get("p2")?.({ models: [] });
    await vi.waitFor(() => expect(dispatches).toEqual(["p0", "p1", "p15", "p2", "p15"]));
    expect(peakInFlight).toBe(3);

    pending.get("p15")?.({
      models: [{ providerId: "fixture", modelId: "m-g2" }],
      profiles: [],
      features: allFalseFeatures,
    });
    await vi.waitFor(() => expect(catalogs.get("p15")?.value?.features).toEqual(allFalseFeatures));

    const finalSnapG2 = projector(makeShell(projects), true, undefined, undefined, {
      watched: new Map(),
      tasks: new Map(),
      historyVersion: 3,
      commandOutcomes: new Map(),
    });
    const finalP15G2 = finalSnapG2.snapshot.projects.find((p) => p.id === "p15");
    expect(finalP15G2?.core?.features).toEqual(allFalseFeatures);
    expect(finalP15G2?.profiles).toEqual([]);
    expect(finalP15G2?.models).toEqual([{ providerId: "fixture", modelId: "m-g2" }]);
  });
});
