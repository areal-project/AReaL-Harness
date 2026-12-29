import { assertHostProtocolFrame } from "../test-fixtures/host-protocol-frame.js";
import { describe, expect, it, vi } from "vite-plus/test";
import { HostClient, type ShellRead } from "@areal/client";
import { call } from "./services.js";
import { currentErrorText, currentTranslate } from "./errors/currentErrorText.js";
import {
  chooseHostProject,
  createWorkbenchRoutes,
  hostDesktopCommand,
  hostPlatformCapabilities,
  openingAuthorization,
  outcomeUnknown,
  desktopWindowCommand,
} from "./host-workbench.js";
import { hostCommandError, readCommandResult } from "./desktop-response.js";
import type { PlatformServices } from "./services.js";
import { refreshModelCatalogs } from "./host-auxiliary-reads.js";

const projectIds = ["a".repeat(24), "b2d53244-22c4-42e3-a2b4-d396aa3324ff"];
describe.each(projectIds)("project registration ownership %s", (projectId) => {
  const root = "/selected/workspace";
  const makeShellRead = (
    overrides: {
      subscriptionId?: string;
      connectionId?: string;
      gatewayGeneration?: string;
      navState?: "available" | "unknown";
      hidden?: boolean;
      omitProjectMeta?: boolean;
    } = {},
  ): ShellRead =>
    ({
      subscriptionId: overrides.subscriptionId ?? "sub-1",
      sequence: 0,
      connectionId: overrides.connectionId ?? "same",
      gatewayGeneration: overrides.gatewayGeneration ?? "gen-1",
      snapshot: {
        projects: [
          {
            projectId: "host-other",
            workspace: root,
            alias: { sourceId: "other", projectId: "b".repeat(24) },
            state: "ready",
            summaries: { state: "fresh", items: [] },
            attention: { state: "fresh", count: 0 },
          },
          {
            projectId: "host-original",
            workspace: root,
            alias: { sourceId: "original", projectId },
            state: "ready",
            summaries: { state: "fresh", items: [] },
            attention: { state: "fresh", count: 0 },
          },
        ],
        navigation: [
          {
            sourceId: "original",
            state: overrides.navState ?? "available",
            bindings: [{ projectId: "host-original", alias: projectId, owned: true }],
            projects: overrides.omitProjectMeta
              ? {}
              : {
                  [projectId]: overrides.hidden !== undefined ? { hidden: overrides.hidden } : {},
                },
            threads: {},
            projectOrder: [projectId],
            sections: [],
            sidebarThreadOrder: [],
            sidebarRevision: 1,
            preferences: {},
            settings: {},
          },
        ],
      },
    }) as unknown as ShellRead;

  it("accepts the registered ID and bounds opaque IDs by UTF-8 bytes", async () => {
    const workbench = vi.fn().mockResolvedValue({ projectId });
    const client = {
      snapshot: () => ({ connection: "ready", identity: {} }),
      writable: () => true,
      workbench,
      refreshShell: vi.fn(),
    } as unknown as HostClient;
    const choose = () => chooseHostProject(client, (register) => register(root), "original");
    expect(await choose()).toBe(projectId);
    for (const invalid of ["", "项".repeat(86), null]) {
      workbench.mockResolvedValueOnce({ projectId: invalid });
      await expect(choose()).rejects.toThrow("项目登记结果无效");
    }
  });

  it("finds a lost reply by directory and original source without repeating the write", async () => {
    const lost = Object.assign(new Error("timeout"), { clientCode: "TIMEOUT" });
    const workbench = vi.fn().mockRejectedValue(lost);
    const accepted = makeShellRead({ subscriptionId: "sub-accepted", omitProjectMeta: true });
    const refreshShell = vi.fn(async () => accepted);
    const client = {
      snapshot: () => ({
        connection: "ready",
        identity: {
          connectionId: "same",
          hostId: "h1",
          hostGeneration: "g1",
          gatewayGeneration: "gen-1",
        },
      }),
      writable: () => true,
      workbench,
      refreshShell,
      readsSnapshot: () => ({ shell: { state: "fresh", value: accepted } }),
    } as unknown as HostClient;
    expect(await chooseHostProject(client, (register) => register(root), "original")).toBe(
      projectId,
    );
    expect(workbench).toHaveBeenCalledExactlyOnceWith("worktree.project.add", {
      root,
      sourceId: "original",
    });
    expect(refreshShell).toHaveBeenCalledOnce();
    await expect(chooseHostProject(client, (register) => register(root), "missing")).rejects.toBe(
      lost,
    );
    const denied = Object.assign(new Error("forbidden"), { code: "FORBIDDEN" });
    workbench.mockRejectedValueOnce(denied);
    await expect(chooseHostProject(client, (register) => register(root), "original")).rejects.toBe(
      denied,
    );
    expect(refreshShell).toHaveBeenCalledTimes(2);
  });

  it("refuses timeout recovery when accepted baseline marks alias hidden or source navigation unknown or readback fails", async () => {
    const lost = Object.assign(new Error("timeout"), { clientCode: "TIMEOUT" });
    const makeClient = (shell: ShellRead | null, failRefresh = false) => {
      const workbench = vi.fn().mockRejectedValue(lost);
      const refreshShell = vi.fn(async () => {
        if (failRefresh) throw new Error("shell readback failed");
        return shell;
      });
      const client = {
        snapshot: () => ({
          connection: "ready",
          identity: {
            connectionId: "same",
            hostId: "h1",
            hostGeneration: "g1",
            gatewayGeneration: "gen-1",
          },
        }),
        writable: () => true,
        workbench,
        refreshShell,
        readsSnapshot: () => ({
          shell: shell
            ? { state: "fresh", value: shell }
            : { state: "fresh", value: makeShellRead() },
        }),
      } as unknown as HostClient;
      return { client, workbench, refreshShell };
    };

    // (a) hidden: true 必须保持原不确定异常且不重放写入。
    const hiddenCase = makeClient(makeShellRead({ hidden: true }));
    await expect(
      chooseHostProject(hiddenCase.client, (register) => register(root), "original"),
    ).rejects.toBe(lost);
    expect(hiddenCase.workbench).toHaveBeenCalledTimes(1);

    // (b) sourceNav.state === "unknown"（即便带 bindings 与空 projects）必须保持原不确定异常。
    const unknownNavCase = makeClient(
      makeShellRead({ navState: "unknown", omitProjectMeta: true }),
    );
    await expect(
      chooseHostProject(unknownNavCase.client, (register) => register(root), "original"),
    ).rejects.toBe(lost);
    expect(unknownNavCase.workbench).toHaveBeenCalledTimes(1);

    // (c) refreshShell 读回失败必须保留原不确定异常。
    const failedReadback = makeClient(makeShellRead(), true);
    await expect(
      chooseHostProject(failedReadback.client, (register) => register(root), "original"),
    ).rejects.toBe(lost);
    expect(failedReadback.workbench).toHaveBeenCalledTimes(1);

    // (d) 明确可见（hidden: false）且基线被接受时成功恢复别名。
    const visibleCase = makeClient(makeShellRead({ hidden: false }));
    expect(
      await chooseHostProject(visibleCase.client, (register) => register(root), "original"),
    ).toBe(projectId);
    expect(visibleCase.workbench).toHaveBeenCalledTimes(1);
  });

  it("B1: superseded recovery refresh on real HostClient never certifies old visible baseline while second refresh is pending or hidden", async () => {
    const lost = Object.assign(new Error("timeout"), { clientCode: "TIMEOUT" });
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const shellReply = (subscriptionId: string, hidden: boolean) => ({
      subscriptionId,
      sequence: 0,
      connectionId: "conn-b1",
      gatewayGeneration: "gw-b1",
      snapshot: {
        projects: [
          {
            projectId: "host-original",
            workspace: root,
            projectless: false,
            alias: { sourceId: "original", projectId },
            state: "ready",
            summaries: { state: "fresh", items: [] },
            attention: { state: "fresh", count: 0 },
          },
        ],
        navigation: [
          {
            sourceId: "original",
            state: "available",
            bindings: [{ projectId: "host-original", alias: projectId, projectless: false }],
            projects: { [projectId]: { hidden } },
            threads: {},
            projectOrder: [projectId],
            sections: [],
            sidebarThreadOrder: [],
            sidebarRevision: hidden ? 2 : 1,
            preferences: {},
            settings: {},
          },
        ],
      },
    });

    const subscribeA = deferred<Record<string, unknown>>();
    const subscribeB = deferred<Record<string, unknown>>();
    let subscribeCalls = 0;
    const writeCalls: Array<{ method: string; params: unknown }> = [];

    const transport = {
      request: vi.fn(async (method: string) => {
        if (method === "shell.unsubscribe") return {};
        if (method === "shell.subscribe") {
          subscribeCalls += 1;
          if (subscribeCalls === 1) return shellReply("sub-old-visible", false);
          if (subscribeCalls === 2) return subscribeA.promise;
          return subscribeB.promise;
        }
        return {};
      }),
      write: vi.fn(async (method: string, params: unknown) => {
        writeCalls.push({ method, params });
        throw lost;
      }),
      close: vi.fn(),
    };

    const client = new HostClient({
      origin: "areal-ui://app",
      writes: true,
      bootstrap: async () => ({}),
      transport: async () => ({
        transport,
        identity: {
          hostId: "host-b1",
          hostGeneration: "gen-b1",
          connectionId: "conn-b1",
          gatewayGeneration: "gw-b1",
          writeMethods: ["worktree.project.add"],
        },
        status: {
          hostId: "host-b1",
          generation: "gen-b1",
          state: "ready",
          restartPending: false,
          stopIntent: false,
          capabilities: [],
          projects: [],
        },
      }),
    });
    void client.retry();

    // 等初始可见基线就绪（旧基线为 hidden: false）。
    await vi.waitFor(() => {
      expect(client.readsSnapshot().shell.state).toBe("fresh");
    });

    // 发起 add_project 超时，触发恢复刷新 A。
    const choosePromise = chooseHostProject(client, (register) => register(root), "original");
    await vi.waitFor(() => {
      expect(subscribeCalls).toBe(2);
    });

    // 在刷新 A 返回之前，另一个调用方发起并发刷新 B（推进 #shellEpoch）。
    const concurrentRefreshB = client.refreshShell();
    await vi.waitFor(() => {
      expect(subscribeCalls).toBe(3);
    });

    // 刷新 A 先返回，而 B 仍在 pending：刷新 A 被取代返回 null，旧可见基线绝不能被冒认为恢复成功！
    subscribeA.resolve(shellReply("sub-a-hidden", true));
    await expect(choosePromise).rejects.toBe(lost);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toEqual({
      method: "worktree.project.add",
      params: { root, sourceId: "original" },
    });

    // 随后并发刷新 B 返回 hidden=true，客户端发布隐藏状态。
    subscribeB.resolve(shellReply("sub-b-hidden", true));
    const acceptedB = await concurrentRefreshB;
    expect(acceptedB?.subscriptionId).toBe("sub-b-hidden");
    expect(
      acceptedB?.snapshot.navigation?.find((n: { sourceId: string }) => n.sourceId === "original")
        ?.projects?.[projectId]?.hidden,
    ).toBe(true);

    client.close();
  });

  it("rejects a changed connection during the picker or after admission", async () => {
    let connectionId = "first";
    const workbench = vi.fn(async () => {
      connectionId = "replacement";
      return { projectId };
    });
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId } }),
      writable: () => true,
      workbench,
      refreshShell: vi.fn(),
    } as unknown as HostClient;
    await expect(
      chooseHostProject(client, (register) => {
        connectionId = "second";
        return register(root);
      }),
    ).rejects.toMatchObject({ code: "RESYNC_REQUIRED" });
    expect(workbench).not.toHaveBeenCalled();
    await expect(chooseHostProject(client, (register) => register(root))).rejects.toMatchObject({
      code: "RESYNC_REQUIRED",
    });
    expect(workbench).toHaveBeenCalledOnce();
  });
});

it("coalesces identical workspace and context reads while preserving distinct targets", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const command = vi.fn(async () => {
    await released;
    return { ok: false, error: { code: "CAPACITY_EXCEEDED", message: "busy" } };
  });
  const services = { command } as unknown as PlatformServices;
  const context = {
    projectId: "project",
    threadId: "thread",
    operation: "context" as const,
    offset: 0,
    limit: 1,
  };
  const info = { projectId: "project", threadId: "thread", operation: "info" as const };
  const outcome = Promise.allSettled([
    call(services, "manage", context),
    call(services, "manage", { ...context }),
    call(services, "manage", { ...context, threadId: "other" }),
    call(services, "workspace", info),
    call(services, "workspace", { ...info }),
  ]);
  try {
    await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(3));
    expect(command.mock.calls).toEqual([
      ["manage", context],
      ["manage", { ...context, threadId: "other" }],
      ["workspace", info],
    ]);
  } finally {
    release();
    await outcome;
  }
  await expect(call(services, "workspace", info)).rejects.toMatchObject({
    code: "CAPACITY_EXCEEDED",
  });
  expect(command).toHaveBeenCalledTimes(4);
});

function routeDesktopCommand(
  desktop: Pick<PlatformServices, "command">,
  host: ReturnType<typeof vi.fn>,
  ready: () => boolean,
) {
  return desktopWindowCommand(
    { writable: ready } as unknown as HostClient,
    desktop as PlatformServices,
    host as PlatformServices["command"],
    () => "source",
    () => {},
  );
}

function setup(answer: (method: string, params: unknown) => unknown) {
  const calls: Array<[string, unknown]> = [];
  const client = {
    writable: () => true,
    workbench: async (method: string, params: unknown) => {
      calls.push([method, params]);
      return answer(method, params);
    },
  } as unknown as HostClient;
  const desktop = {
    command: async () => ({
      ok: true,
      value: {
        since: 7,
        days: { "2026-11-04": { activeMs: 60000 }, "2026-11-05": { activeMs: 0 } },
      },
    }),
  } as unknown as PlatformServices;
  const routes = createWorkbenchRoutes(client, desktop, undefined, undefined, () => "fixture")!;
  return { routes, calls };
}

describe("workbench routes", () => {
  it("routes ordinary process reads to Host and queries the original submission", async () => {
    const { routes, calls } = setup(() => ({ confirmed: false }));
    await routes.call("manage", {
      operation: "process",
      projectId: "p",
      threadId: "t",
      id: "id",
      guiOwned: false,
    });
    await routes.call("manage", {
      operation: "processSubmission",
      projectId: "p",
      threadId: "t",
      requestId: "original",
    });
    expect(calls).toEqual([
      ["manage.read", { operation: "process", projectId: "p", threadId: "t", id: "id" }],
      [
        "manage.read",
        { operation: "processSubmission", projectId: "p", threadId: "t", requestId: "original" },
      ],
    ]);
  });
  it("keeps window-bound terminal starts and original submission reads on Host WS", async () => {
    const scope = {
      projectId: "project",
      threadId: "thread",
      requestId: crypto.randomUUID(),
      guiOwned: true,
    };
    const { routes, calls } = setup((method) => {
      if (method === "manage.command") throw new Error("lost reply");
      return { confirmed: false };
    });
    await expect(
      routes.call("manage", { ...scope, operation: "processStart", terminal: true, tty: true }),
    ).rejects.toMatchObject({ submissionUnknown: true, requestId: scope.requestId });
    await expect(
      routes.call("manage", { ...scope, operation: "processSubmission" }),
    ).resolves.toEqual({ value: { confirmed: false } });
    expect(calls).toEqual([
      ["manage.command", { ...scope, operation: "processStart", terminal: true, tty: true }],
      ["manage.read", { ...scope, operation: "processSubmission" }],
    ]);
  });

  it("reads service status for the active source and observes a stopped Host without waking it", async () => {
    const status = {
      connected: true,
      canStop: false,
      busy: true,
      starting: 2,
      providerUpdating: true,
      projects: [],
    };
    const { routes, calls } = setup(() => status);
    expect(await call({ workbench: routes } as PlatformServices, "serviceStatus", {})).toEqual(
      status,
    );
    expect(calls).toEqual([
      [
        "desktop.command",
        { sourceId: "fixture", command: "resources", request: { operation: "status" } },
      ],
    ]);
    const start = vi.fn(),
      retry = vi.fn();
    const offline = createWorkbenchRoutes(
      { writable: () => false, retry } as unknown as HostClient,
      {
        snapshot: async () => ({ serviceSummary: { state: "stopped", busy: false } }),
        shell: { hostLifecycle: start },
      } as unknown as PlatformServices,
      undefined,
      undefined,
      () => undefined,
    );
    expect(await offline.call("serviceStatus", {})).toMatchObject({
      value: { connected: false, canStop: false },
    });
    expect(start).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it("retains the original process request when an accepted receipt cannot be decoded", async () => {
    const request = {
      operation: "processStart" as const,
      projectId: "p",
      threadId: "t",
      requestId: crypto.randomUUID(),
      argv: ["fixture"],
    };
    const workbench = vi.fn(async (method, _payload, commandId) => ({
      method,
      commandId,
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: {},
    }));
    const routes = createWorkbenchRoutes(
      { writable: () => true, workbench } as unknown as HostClient,
      undefined,
      undefined,
      undefined,
      () => "source",
    );
    await expect(
      call({ workbench: routes } as PlatformServices, "manage", request),
    ).rejects.toMatchObject({ submissionUnknown: true, requestId: request.requestId });
    expect(workbench).toHaveBeenCalledTimes(1);
  });

  it("reads analytics through Host without importing desktop history", async () => {
    const { routes, calls } = setup((method) => (method === "analytics.read" ? { tokens: 1 } : {}));
    expect(await routes.call("analytics", { operation: "read" })).toEqual({ value: { tokens: 1 } });
    expect(calls.map(([method]) => method)).toEqual(["analytics.read"]);
  });

  it("reports an unavailable analytics sync without falling back to Node", async () => {
    const { routes } = setup((method) => {
      if (method === "analytics.sync")
        throw Object.assign(new Error("down"), { code: "CAPABILITY_UNAVAILABLE" });
      return {};
    });
    await expect(routes.call("analytics", { operation: "sync" })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
    });
  });
});

describe("library routes without a desktop adapter", () => {
  const state = {
    projects: {},
    threads: {},
    projectOrder: [],
    sections: [{ id: "inbox", title: "Inbox" }],
    sidebarThreadOrder: [],
    sidebarRevision: 1,
    settings: {},
  };
  function library(answer: (commandId: string) => unknown) {
    const commands: string[] = [];
    const client = {
      writable: () => true,
      workbench: async (_method: string, _params: unknown, commandId: string) => {
        commands.push(commandId);
        return answer(commandId);
      },
    } as unknown as HostClient;
    return {
      commands,
      routes: createWorkbenchRoutes(client, undefined, undefined, undefined, () => "fixture")!,
    };
  }

  it("returns a confirmed receipt and leaves unrelated commands to their owner", async () => {
    const { routes, commands } = library((commandId) => ({
      commandId,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: state,
    }));
    expect(
      await call({ workbench: routes } as PlatformServices, "library", {
        operation: "createSection",
        title: "Inbox",
      }),
    ).toEqual(state);
    expect(await routes.call("hostInstallation", { operation: "status" })).toBeUndefined();
    expect(commands).toHaveLength(1);
  });

  it("routes navigation preferences through Host", async () => {
    const { routes, commands } = library((commandId) => ({
      commandId,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: state,
    }));
    expect(
      await routes.call("library", { operation: "settings", key: "sidebarSort", value: "manual" }),
    ).toEqual({ value: state });
    expect(commands).toHaveLength(1);
  });

  it("keeps a definite rejection distinct from an unknown result without retrying", async () => {
    const { routes, commands } = library(() => {
      throw Object.assign(new Error("Denied"), { code: "FORBIDDEN", submissionUnknown: false });
    });
    await expect(
      routes.call("library", { operation: "createSection", title: "Inbox" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", submissionUnknown: false });
    expect(commands).toHaveLength(1);
  });

  it.each([
    [{ code: "TARGET_CHANGED" }, false],
    [{ code: "TARGET_CHANGED", submissionUnknown: true }, true],
    [{ code: "SUBMISSION_UNKNOWN" }, true],
    [new Error("socket closed"), true],
  ])("treats only a missing reply as an unknown result: %j", (failure, unknown) => {
    expect(outcomeUnknown(failure)).toBe(unknown);
  });

  it.each([null, {}, { submissionUnknown: false }, { submissionUnknown: true }])(
    "does not report an invalid or unconfirmed receipt as success: %j",
    async (receipt) => {
      const { routes, commands } = library(() => receipt);
      await expect(
        routes.call("library", { operation: "createSection", title: "Inbox" }),
      ).rejects.toMatchObject({ submissionUnknown: true });
      expect(commands).toHaveLength(1);
    },
  );
});

describe("Worktree Host routing", () => {
  it("preserves the domain request ID and validates the result through the shared workspace contract", async () => {
    const calls: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const settings = {
      worktreeRoot: "/isolated/worktrees",
      branchPrefix: "web",
      fetchBeforeCreate: false,
      autoCleanup: false,
      keepCount: 10,
    };
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown, commandId?: string) => {
        calls.push({ method, params, commandId });
        return {
          commandId,
          method,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: settings,
        };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    expect(
      await call({ workbench: routes } as PlatformServices, "workspace", {
        operation: "worktreeSettings",
        worktreeRoot: settings.worktreeRoot,
        branchPrefix: "web",
        expectedRevision: 3,
      }),
    ).toEqual(settings);
    expect(calls[0].params).toMatchObject({ expectedRevision: 3 });
    expect(calls[0].commandId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await routes.call("workspace", { operation: "gitPush" })).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("does not replay a lost Worktree creation or discard its original request ID", async () => {
    const calls: unknown[] = [];
    const client = {
      writable: () => true,
      workbench: async (_method: string, params: unknown) => {
        calls.push(params);
        throw new Error("Connection lost");
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    await expect(
      routes.call("workspace", {
        operation: "worktreeCreate",
        projectId: "p",
        requestId: "original",
      }),
    ).rejects.toMatchObject({ submissionUnknown: true });
    expect(calls).toEqual([{ operation: "worktreeCreate", projectId: "p", requestId: "original" }]);
  });
});

describe("task directory Host routing", () => {
  it("rejects a misplaced executionProjectId and malformed mock receipts", () => {
    const params = {
      operation: "taskCreate",
      projectId: "project",
      requestId: crypto.randomUUID(),
      mode: "scheduled",
      objective: "fixture",
      schedule: { at: 1800000000 },
    };
    const result = { data: [], errors: [], owners: [], hasMore: false };
    assertHostProtocolFrame("tasks.read", { operation: "list" }, result);
    expect(() => assertHostProtocolFrame("tasks.read", { operation: "list" }, {})).toThrow(
      "tasks.read result",
    );
    // executionProjectId 可在请求顶层出现，但不得混入 schedule。
    const invalid = { ...params, schedule: { ...params.schedule, executionProjectId: "project" } };
    expect(() => assertHostProtocolFrame("tasks.command", params, {})).toThrow(
      "tasks.command result",
    );
    expect(() => assertHostProtocolFrame("tasks.command", invalid, {})).toThrow(
      /tasks.command request:.*schedule.*additional properties/,
    );
  });

  const catalog = {
    data: [],
    errors: [],
    hasMore: false,
    owners: [
      {
        projectId: "project",
        status: "unobserved",
        source: "published",
        coverage: { kind: "empty" },
        readAt: 1,
      },
    ],
    source: "published",
    executionState: "unobserved",
  };

  it("preserves preview identity and uses the shared response validator", async () => {
    const requests: unknown[] = [];
    let response: unknown = catalog;
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown) => {
        requests.push([method, params]);
        return response;
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    const params = {
      operation: "preview" as const,
      projectId: "project",
      requestId: crypto.randomUUID(),
      viewEpoch: 4,
      limit: 30,
    };
    response = {
      ...catalog,
      projectId: params.projectId,
      requestId: params.requestId,
      viewEpoch: params.viewEpoch,
    };
    expect(await call({ workbench: routes } as PlatformServices, "tasks", params)).toEqual(
      response,
    );
    expect(requests).toEqual([["tasks.read", params]]);
    assertHostProtocolFrame("tasks.read", params, response);
    response = {
      ...(response as object),
      owners: [{ projectId: "project", status: "unobserved" }],
    };
    await expect(
      call({ workbench: routes } as PlatformServices, "tasks", params),
    ).rejects.toThrow();
  });

  it("does not dispatch without negotiated permission, nor writes before the backend is ready", async () => {
    let allowed = false;
    const client = {
      writable: () => allowed,
      workbench: async () => {
        throw new Error("must not dispatch");
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => undefined)!;
    expect(await routes.call("tasks", { operation: "preview" })).toBeUndefined();
    allowed = true;
    await expect(routes.call("trajectory", { operation: "retry" })).rejects.toMatchObject({
      message: "工作台后台尚未就绪，请稍后再试",
      submissionUnknown: false,
    });
  });
});

describe("trajectory and feedback Host routing", () => {
  it("checks feedback preferences through the shared contract and preserves uncertain submissions", async () => {
    const status = {
      enabled: false,
      connected: false,
      installation: null,
      account: null,
      destination: null,
      opted_in: false,
    };
    const calls: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown, commandId?: string) => {
        calls.push({ method, params, commandId });
        if (method === "trajectory.command") throw new Error("lost reply");
        if (!commandId) return status;
        return {
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: status,
        };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    const services = { workbench: routes } as PlatformServices;
    expect(await call(services, "feedback", { operation: "preference", enabled: false })).toEqual(
      status,
    );
    expect(await call(services, "feedback", { operation: "status" })).toEqual(status);
    await expect(routes.call("trajectory", { operation: "retry" })).rejects.toMatchObject({
      submissionUnknown: true,
    });
    expect(calls.map((entry) => entry.method)).toEqual([
      "feedback.command",
      "feedback.read",
      "trajectory.command",
    ]);
    expect(calls.some((entry) => "sourceId" in (entry.params as object))).toBe(false);
  });
});

type SettingsWrite =
  | { scope: "user"; target: "marketplace" }
  | { scope: "project"; projectId: string; pluginId: string }
  | { scope: "provider"; providerId: string };

const settingsWrites: SettingsWrite[] = [
  { scope: "user", target: "marketplace" },
  { scope: "project", projectId: "A", pluginId: "sample@official" },
  { scope: "project", projectId: "B", pluginId: "sample@official" },
  { scope: "provider", providerId: "local" },
];

it("keeps each settings write scoped to its target without an active project", async () => {
  const workbench = vi.fn(async (method: string, _params: unknown, commandId: string) => ({
    method,
    commandId,
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: { revision: 4 },
  }));
  const client = { writable: () => true, workbench } as unknown as HostClient;
  let source: string | undefined;
  const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => source)!;
  for (const entry of settingsWrites) {
    switch (entry.scope) {
      case "user":
        await routes.call("manage", { operation: "marketplaceUpdate", expectedRevision: 3 });
        break;
      case "project":
        await routes.call("manage", {
          operation: "pluginConfigure",
          scope: entry.scope,
          projectId: entry.projectId,
          id: entry.pluginId,
          enabled: true,
          expectedRevision: 3,
        });
        break;
      case "provider":
        source = "workbench";
        await routes.call("providers", {
          operation: "save",
          provider: {
            id: entry.providerId,
            name: "Local",
            protocol: "responses",
            baseUrl: "https://example.org",
            models: [],
            enabled: true,
            parameters: {},
          },
          authentication: "none",
          expectedRevision: "r1",
        });
        break;
      default:
        entry satisfies never;
    }
  }
  expect(workbench.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["plugins.command", { operation: "marketplaceUpdate", expectedRevision: 3 }],
    ...["A", "B"].map((projectId) => [
      "plugins.command",
      {
        operation: "pluginConfigure",
        projectId,
        id: "sample@official",
        enabled: true,
        expectedRevision: 3,
      },
    ]),
    [
      "providers.command",
      expect.objectContaining({
        expectedRevision: "r1",
        provider: expect.objectContaining({ id: "local" }),
      }),
    ],
  ]);
});

describe("plugin store Host routing", () => {
  it("keeps an uncertain plugin write visible and never submits it twice", async () => {
    const workbench = vi.fn().mockRejectedValue(
      Object.assign(new Error("Host command failed"), {
        code: "CORE_UNAVAILABLE",
        submissionUnknown: true,
      }),
    );
    const client = { writable: () => true, workbench } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    const error = await routes
      .call("manage", {
        operation: "pluginConfigure",
        scope: "user",
        id: "sample@official",
        enabled: true,
        expectedRevision: 3,
      })
      .catch((cause: unknown) => cause);
    expect(workbench).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ commandId: workbench.mock.calls[0][2], submissionUnknown: true });
    expect(currentErrorText(error)).toBe(currentTranslate("errors.SUBMISSION_UNKNOWN"));
  });

  it("syncs the default user marketplace only through the negotiated Host command", async () => {
    const request = { operation: "marketplaceSyncDefault", expectedRevision: 3 } as const;
    const receipt = { revision: 4, data: [], marketplaces: [], errors: [] };
    const workbench = vi.fn(async (method: string, _params: unknown, commandId?: string) => ({
      commandId,
      method,
      admissionState: "accepted",
      submissionUnknown: false,
      receipt,
    }));
    let available = true;
    const client = {
      writable: (method: string) => available && method === "plugins.command",
      workbench,
    } as unknown as HostClient;
    const command = vi.fn();
    const services = {
      workbench: createWorkbenchRoutes(client, undefined, undefined, undefined, () => undefined),
      command,
    } as unknown as PlatformServices;
    await expect(call(services, "manage", request)).resolves.toEqual(receipt);
    expect(workbench).toHaveBeenCalledWith("plugins.command", request, expect.any(String));
    available = false;
    await expect(call(services, "manage", request)).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
      submissionUnknown: false,
    });
    expect(workbench).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  });

  it("reads and writes the plugin store through Host with only the fields Host owns", async () => {
    const requests: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown, commandId?: string) => {
        requests.push({ method, params, commandId });
        return commandId
          ? {
              commandId,
              method,
              admissionState: "accepted",
              submissionUnknown: false,
              receipt: { ok: 1 },
            }
          : { revision: 1, data: [] };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    await routes.call("manage", { operation: "plugins", projectId: "project" });
    await routes.call("manage", {
      operation: "pluginResolve",
      projectId: "project",
      id: "web-search@areal-official",
      expectedRevision: 1,
    });
    const install = await routes.call("manage", {
      operation: "pluginInstall",
      projectId: "project",
      requestId: "r",
      scope: "project",
      id: "web-search@areal-official",
      expectedRevision: 1,
      source: "/market/web-search",
      expectedDigest: "a".repeat(64),
    });
    await routes.call("manage", {
      operation: "pluginConfigure",
      projectId: "project",
      requestId: "r",
      scope: "user",
      id: "web-search@areal-official",
      enabled: false,
      expectedRevision: 2,
    });
    await routes.call("manage", {
      operation: "pluginConfigure",
      projectId: "project",
      requestId: "r",
      scope: "project",
      id: "web-search@areal-official",
      enabled: true,
      expectedRevision: 3,
    });
    const mcp = { projectId: "project", name: "docs", expectedRevision: 4 };
    const save = { ...mcp, operation: "mcpSave", server: { command: "docs" } };
    const remove = { ...mcp, operation: "mcpRemove", expectedRevision: 5 };
    await routes.call("manage", save);
    await routes.call("manage", remove);
    expect(install).toEqual({ value: { ok: 1 } });
    expect(requests.map(({ method, params }) => [method, params])).toEqual([
      ["plugins.read", { operation: "plugins", projectId: "project" }],
      [
        "plugins.command",
        {
          operation: "pluginResolve",
          id: "web-search@areal-official",
          expectedRevision: 1,
          projectId: "project",
        },
      ],
      [
        "plugins.command",
        {
          operation: "pluginInstall",
          id: "web-search@areal-official",
          expectedRevision: 1,
          source: "/market/web-search",
          expectedDigest: "a".repeat(64),
          projectId: "project",
        },
      ],
      [
        "plugins.command",
        {
          operation: "pluginConfigure",
          id: "web-search@areal-official",
          enabled: false,
          expectedRevision: 2,
        },
      ],
      [
        "plugins.command",
        {
          operation: "pluginConfigure",
          id: "web-search@areal-official",
          enabled: true,
          expectedRevision: 3,
          projectId: "project",
        },
      ],
      ["plugins.command", save],
      ["plugins.command", remove],
    ]);
  });
});

describe("task management Host routing", () => {
  it("routes management reads without admitting picker or task submission operations", async () => {
    const requests: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown, commandId?: string) => {
        requests.push({ method, params, commandId });
        return { fixture: true };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    for (const operation of [
      "server",
      "profile",
      "skills",
      "skill",
      "pluginComponents",
      "pluginHooks",
      "pluginMcp",
      "processes",
      "process",
      "processWait",
      "processOutput",
      "executions",
      "execution",
      "executionWait",
      "executionTrace",
      "workgroups",
      "workgroupPolicy",
      "workgroup",
      "workgroupWait",
      "workflows",
      "workflow",
      "tasks",
      "taskInbox",
      "taskRuns",
      "taskRun",
    ]) {
      expect(await routes.call("manage", { operation, projectId: "project" })).toEqual({
        value: { fixture: true },
      });
      expect(requests.at(-1)).toEqual({
        method: "manage.read",
        params: { operation, projectId: "project" },
        commandId: undefined,
      });
    }
    const count = requests.length;
    for (const operation of [
      "pluginArchivePick",
      "taskReply",
      "taskCreate",
      "taskRunNow",
      "taskUpdate",
      "taskDraftConfirm",
      "unknown",
    ]) {
      expect(await routes.call("manage", { operation, projectId: "project" })).toBeUndefined();
    }
    expect(requests).toHaveLength(count);
  });

  it.each(["processStart", "taskStopRun", "taskResumeRun"])(
    "preserves %s request identity and does not replay an uncertain submission",
    async (operation) => {
      const requests: Array<{ method: string; params: unknown; commandId?: string }> = [];
      const client = {
        writable: () => true,
        workbench: async (method: string, params: unknown, commandId?: string) => {
          requests.push({ method, params, commandId });
          throw new Error("Connection lost");
        },
      } as unknown as HostClient;
      const routes = createWorkbenchRoutes(
        client,
        undefined,
        undefined,
        undefined,
        () => "source",
      )!;
      const input = {
        operation,
        projectId: "project",
        requestId: crypto.randomUUID(),
        ...(operation === "processStart"
          ? { threadId: "thread", argv: ["/bin/echo", "fixture"], lifetime: "turn" }
          : {
              taskId: "task",
              expectedRevision: 2,
              ...(operation === "taskResumeRun" ? { expectedRunId: "run" } : {}),
            }),
      };
      await expect(routes.call("manage", input)).rejects.toMatchObject({ submissionUnknown: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "manage.command",
        params: input,
      });
      expect(requests[0].commandId).toMatch(/^[a-f0-9-]{36}$/);
      expect(requests[0].commandId).not.toBe(input.requestId);
    },
  );

  it("returns the Core task shape for pause and resume while preserving a supplied domain request ID", async () => {
    const requests: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const client = {
      writable: () => true,
      workbench: async (method: string, params: { operation: string }, commandId?: string) => {
        requests.push({ method, params, commandId });
        return {
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: {
            id: "task",
            revision: 2,
            channelSequence: 0,
            owner: "desktop-owner",
            mode: "scheduled",
            interactionMode: "interactive",
            objective: "fixture",
            paused: params.operation === "taskPause",
            cancelled: false,
            runs: [],
            runCount: 0,
            archivedRunCount: 0,
            runsComplete: true,
            pendingQuestions: 0,
          },
        };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    const services = { workbench: routes } as PlatformServices;
    const requestId = crypto.randomUUID();
    expect(
      await call(services, "manage", {
        operation: "taskPause",
        projectId: "project",
        taskId: "task",
        expectedRevision: 1,
        requestId,
      }),
    ).toMatchObject({ paused: true });
    expect(
      await call(services, "manage", {
        operation: "taskResume",
        projectId: "project",
        taskId: "task",
        expectedRevision: 2,
      }),
    ).toMatchObject({ paused: false });
    expect(requests[0].params).toMatchObject({ requestId });
    expect(
      requests.every((request) => request.method === "manage.command" && request.commandId),
    ).toBe(true);
    expect(await routes.call("manage", { operation: "providerSave" })).toBeUndefined();
  });
});

describe("provider Host routing", () => {
  it.each(["list", "saveAndApply"])(
    "refreshes the same-generation model catalog after providers %s confirms a saved credential",
    async (operation) => {
      let saved = false;
      const query = vi.fn(async () => ({
        models: [{ providerId: "theta", modelId: "theta-model", available: saved }],
      }));
      const status = () => ({
        revision: saved ? "saved" : "initial",
        credentialStates: { theta: saved ? "available" : "unavailable" },
        projects: [{ projectId: "project", applied: saved }],
      });
      const client = {
        writable: () => true,
        snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
        query,
        workbench: async (method: string, _params: unknown, commandId?: string) =>
          method === "providers.read"
            ? status()
            : {
                method,
                commandId,
                admissionState: "accepted",
                submissionUnknown: false,
                receipt: status(),
              },
      } as unknown as HostClient;
      const routes = createWorkbenchRoutes(
        client,
        undefined,
        undefined,
        undefined,
        () => "source",
      )!;
      const catalogs = new Map<string, { identity: string; value?: Record<string, unknown> }>();
      const refresh = () =>
        refreshModelCatalogs(
          client,
          [{ projectId: "project", state: "ready", serviceGeneration: "generation" }],
          catalogs,
          refresh,
        );
      await routes.call("providers", { operation: "list" });
      refresh();
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
      expect(catalogs.get("project")?.value?.models).toMatchObject([{ available: false }]);
      saved = true;
      await routes.call("providers", { operation });
      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
      expect(catalogs.get("project")?.value?.models).toMatchObject([{ available: true }]);
    },
  );

  it("sends the original storage reset ID in the command envelope only", async () => {
    const commandId = crypto.randomUUID();
    const workbench = vi.fn(async (method, _params, id) => ({
      method,
      commandId: id,
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: {},
    }));
    const client = { writable: () => true, workbench } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source");
    const payload = { operation: "resetStorage", expectedRevision: "revision-A" };
    await routes.call("providers", { ...payload, commandId });
    expect(workbench).toHaveBeenCalledExactlyOnceWith("providers.command", payload, commandId);
  });

  it("keeps discovery credentials on the managed command route and never exposes revealKey", async () => {
    const calls: Array<{ method: string; params: unknown; commandId?: string }> = [];
    const client = {
      writable: () => true,
      workbench: async (method: string, params: unknown, commandId?: string) => {
        calls.push({ method, params, commandId });
        return {
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { models: ["fixture"] },
        };
      },
    } as unknown as HostClient;
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source")!;
    const request = {
      operation: "discover",
      connection: {
        baseUrl: "https://example.invalid",
        protocol: "responses",
        credential: { kind: "draft", value: "synthetic-key" },
      },
    };
    expect(await routes.call("providers", request)).toEqual({ value: { models: ["fixture"] } });
    expect(calls[0]).toMatchObject({
      method: "providers.command",
      params: request,
    });
    expect(calls[0].commandId).toBeTruthy();
    expect(
      await routes.call("providers", {
        operation: "revealKey",
        id: "provider",
        expectedRevision: "revision",
      }),
    ).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe("authorization pages", () => {
  it("opens plugin and ChatGPT authorization pages and cancels a login it cannot open", async () => {
    const calls: unknown[] = [];
    const run = async (name: string, params: Record<string, unknown>) => {
      calls.push([name, params.operation]);
      if (name === "manage")
        return { ok: true as const, value: { status: "pending", authorizationUrl: "https://a" } };
      if (params.operation === "login")
        return { ok: true as const, value: { authUrl: "https://b" } };
      return { ok: true as const, value: null };
    };
    const opened: string[] = [];
    const command = openingAuthorization(run, async (url) => {
      opened.push(url);
      if (url === "https://b") throw new Error("blocked");
    });
    await command("manage", { operation: "pluginAuth", authOperation: "start" });
    await command("manage", { operation: "pluginAuth", authOperation: "status" });
    await expect(command("chatgpt", { operation: "login", provider: "p" })).rejects.toThrow(
      "blocked",
    );
    expect(opened).toEqual(["https://a", "https://b"]);
    expect(calls.at(-1)).toEqual(["chatgpt", "cancel"]);
  });
});

describe("local web desktop commands", () => {
  it("forwards only listed commands and opens desktop settings except computer control", async () => {
    const calls: unknown[] = [];
    const client = {
      writable: () => true,
      workbench: async (
        method: string,
        params: { command: string; request: { fail?: boolean } },
      ) => {
        calls.push([method, params]);
        if (params.request.fail) throw Object.assign(new Error("Core refused"), { code: "x" });
        if (params.command === "media") return { uploads: [], archived: false };
        return { done: true };
      },
    } as unknown as HostClient;
    const command = hostDesktopCommand(client, hostCommandError);
    expect(await command("connect", { projectId: "p" })).toEqual({
      ok: true,
      value: { done: true },
    });
    expect(await command("connect", { fail: true } as never)).toEqual({
      ok: false,
      error: { code: "x", message: "Core refused" },
    });
    expect(await command("media", { projectId: "p", threadId: "t", operation: "list" })).toEqual({
      ok: true,
      value: { uploads: [], archived: false },
    });
    expect(calls[0]).toEqual([
      "desktop.command",
      { command: "connect", request: { projectId: "p" } },
    ]);
    const capabilities = hostPlatformCapabilities(client, undefined, "source");
    expect(capabilities?.mutations).toBe(true);
    expect(capabilities?.settings).toContain("providers");
    expect(capabilities?.settings).not.toContain("电脑控制");
    expect(hostPlatformCapabilities(client, undefined, undefined)?.mutations).toBe(false);
  });

  it("keeps an unconfirmed direct drain visible unless Host supplied a definite outcome", async () => {
    const workbench = vi.fn();
    const client = { writable: () => true, workbench } as unknown as HostClient;
    const command = hostDesktopCommand(client, hostCommandError);
    const params = { operation: "serverDrain" as const, projectId: "p" };
    for (const [detail, unknown] of [
      [{}, true],
      [{ submissionUnknown: false }, false],
      [{ outcome: { kind: "rejected" }, submissionUnknown: true }, false],
    ] as const) {
      workbench.mockRejectedValueOnce(
        Object.assign(new Error("unconfirmed drain"), { code: "SUBMISSION_UNKNOWN", ...detail }),
      );
      const result = await command("manage", params);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unexpected drain receipt");
      expect(result.error.code).toBe("SUBMISSION_UNKNOWN");
      expect(result.error.submissionUnknown === true).toBe(unknown);
      expect(readCommandResult(result)).toEqual(result);
    }
    expect(workbench).toHaveBeenCalledTimes(3);
  });

  it("preserves a migration block for read-only history recovery", async () => {
    const client = {
      writable: () => true,
      workbench: async () => {
        throw Object.assign(new Error("blocked"), { code: "MIGRATION_PENDING" });
      },
    } as unknown as HostClient;
    expect(
      await hostDesktopCommand(client, hostCommandError)("connect", { projectId: "p" }),
    ).toEqual({
      ok: false,
      error: { code: "MIGRATION_PENDING", message: "blocked" },
    });
  });
});

it.each([true, false])(
  "reconnect restores the owning transports before returning on desktop=%s",
  async (native) => {
    const events: string[] = [];
    const client = {
      retry: async () => {
        events.push("host");
      },
      snapshot: () => ({ connection: "ready" }),
    } as unknown as HostClient;
    const desktop = native
      ? ({
          shell: {
            hostLifecycle: async () => {
              events.push("desktop");
              return { ok: true, value: null };
            },
          },
        } as unknown as PlatformServices)
      : undefined;
    const routes = createWorkbenchRoutes(client, desktop, undefined, undefined, () => "fixture");
    expect(await routes.call("connectService", {})).toEqual({ value: null });
    expect(events).toEqual(native ? ["desktop", "host"] : ["host"]);
  },
);

describe("library Host-only routing", () => {
  it("uses the same confirmed Host receipt for non-native preferences", async () => {
    const state = {
      projects: {},
      threads: {},
      projectOrder: [],
      sections: [],
      sidebarThreadOrder: [],
      sidebarRevision: 0,
      settings: {},
    };
    const workbench = vi.fn(async (method: string, _params: unknown, commandId: string) => ({
      commandId,
      method,
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: state,
    }));
    const client = { writable: () => true, workbench } as unknown as HostClient;
    const native = vi.fn();
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "fixture");
    expect(
      await call({ command: native, workbench: routes } as unknown as PlatformServices, "library", {
        operation: "settings",
        key: "terminalFontFamily",
        value: "monospace",
      }),
    ).toEqual(state);
    expect(workbench).toHaveBeenCalledWith(
      "library.command",
      {
        operation: "settings",
        key: "terminalFontFamily",
        value: "monospace",
      },
      expect.any(String),
    );
    expect(native).not.toHaveBeenCalled();
  });

  it("rejects bypassing the library receipt route without dispatching either transport", async () => {
    const native = vi.fn();
    const host = vi.fn();
    const route = routeDesktopCommand(
      { command: native } as Pick<PlatformServices, "command">,
      host,
      () => true,
    );
    await expect(
      route("library", { operation: "settings", key: "terminalFontFamily", value: "monospace" }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", submissionUnknown: false });
    expect(native).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
  });

  it.each(["analytics", "tasks", "providers"])(
    "does not send %s through a retired alias",
    async (name) => {
      const native = vi.fn();
      const host = vi.fn();
      const route = routeDesktopCommand(
        { command: native } as Pick<PlatformServices, "command">,
        host,
        () => true,
      );
      await expect(route(name, {})).rejects.toMatchObject({
        code: "CAPABILITY_UNAVAILABLE",
        submissionUnknown: false,
      });
      expect(native).not.toHaveBeenCalled();
      expect(host).not.toHaveBeenCalled();
    },
  );

  it.each([
    { operation: "createSection", title: "Inbox" },
    { operation: "settings", key: "terminalFontFamily", value: "monospace" },
  ] as const)(
    "rejects unavailable library writes before reaching a fallback transport: $operation",
    async (params) => {
      const native = vi.fn();
      const client = { writable: () => false } as unknown as HostClient;
      const routes = createWorkbenchRoutes(
        client,
        undefined,
        undefined,
        undefined,
        () => "fixture",
      );
      await expect(
        call(
          { workbench: routes, command: native } as unknown as PlatformServices,
          "library",
          params,
        ),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", submissionUnknown: false });
      expect(native).not.toHaveBeenCalled();
    },
  );

  it.each([
    "connect",
    "resources",
    "projectless",
    "prepareCreator",
    "chatgpt",
    "configure",
    "continue",
    "dismissRecovery",
    "editMessage",
    "fork",
    "manage",
    "prediction",
    "queue",
    "queueEdit",
    "reconcile",
    "remoteControl",
    "side",
    "workspace",
  ])("never falls back %s to native Main when Host is unready or declines", async (name) => {
    const native = vi.fn(async () => ({ ok: true as const, value: null }));
    const host = vi.fn(async () => ({
      ok: false as const,
      error: { code: "CAPABILITY_UNAVAILABLE", message: "Host declined" },
    }));
    const unready = routeDesktopCommand(
      { command: native } as Pick<PlatformServices, "command">,
      host,
      () => false,
    );
    expect(await unready(name, {})).toMatchObject({
      ok: false,
      error: { code: "CAPABILITY_UNAVAILABLE" },
    });
    expect(native).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();

    const ready = routeDesktopCommand(
      { command: native } as Pick<PlatformServices, "command">,
      host,
      () => true,
    );
    expect(await ready(name, {})).toMatchObject({
      ok: false,
      error: { code: "CAPABILITY_UNAVAILABLE", message: "Host declined" },
    });
    for (const code of ["FORBIDDEN", "methodNotFound"]) {
      host.mockResolvedValueOnce({ ok: false, error: { code, message: "denied" } });
      expect(await ready(name, {})).toMatchObject({ ok: false, error: { code } });
    }
    expect(host).toHaveBeenCalledTimes(3);
    expect(native).not.toHaveBeenCalled();
  });

  const original = "11111111-1111-4111-8111-111111111111";
  it.each([
    [
      "resources",
      { operation: "hooksSave", hooks: [], expectedRevision: "rev" },
      {
        path: "/hooks",
        external: false,
        revision: "new",
        projects: [],
        hooks: [
          { name: "other", event: "PostToolUse", matcher: "*", argv: ["echo"], timeoutMs: 10 },
        ],
      },
    ],
    [
      "resources",
      { operation: "skillToggle", scope: "user", id: "skill", enabled: false, expectedRevision: 3 },
      { revision: 3, warning: null },
    ],
    [
      "resources",
      { operation: "skillSave", scope: "user", id: "skill", content: "new", expectedRevision: 3 },
      null,
    ],
    ["projectless", { operation: "prepare", requestId: original }, { projectId: "p" }],
    ["projectless", { operation: "scratch" }, null],
    [
      "prepareCreator",
      { projectId: "p", profile: { id: "custom", revision: "v1" } },
      {
        projectId: "other",
        profile: { id: "custom", revision: "v1" },
        skill: { id: "creator", name: "Creator", revision: "1", description: "" },
        provenance: { upstream: "source", revision: "1", contentDigest: "a".repeat(64) },
      },
    ],
  ] as const)(
    "preserves an unconfirmed %s write after loss or an invalid receipt",
    async (name, request, invalid) => {
      const workbench = vi
        .fn()
        .mockRejectedValueOnce(new Error("disconnected"))
        .mockRejectedValueOnce(Object.assign(new Error("unknown"), { code: "SUBMISSION_UNKNOWN" }))
        .mockResolvedValueOnce(invalid);
      const publish = vi.fn();
      const native = vi.fn();
      const client = {
        writable: () => true,
        snapshot: () => ({ connection: "ready", identity: { connectionId: "original" } }),
        workbench,
      } as unknown as HostClient;
      const host = hostDesktopCommand(client, hostCommandError, publish, () => "source");
      const command = desktopWindowCommand(
        client,
        { command: native } as unknown as PlatformServices,
        host,
        () => "source",
        vi.fn(),
      );
      const services = { command } as PlatformServices;
      for (const count of [1, 2, 3]) {
        await expect(call(services, name, request as never)).rejects.toMatchObject({
          submissionUnknown: true,
          ...(count === 3 && { code: "DESKTOP_RESPONSE_INVALID" }),
          ...("requestId" in request && { requestId: original }),
        });
        expect(workbench).toHaveBeenCalledTimes(count);
        expect(workbench).toHaveBeenLastCalledWith("desktop.command", {
          command: name,
          sourceId: "source",
          request,
        });
      }
      expect(native).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("keeps a late creator receipt on its original connection", async () => {
    let connectionId = "original";
    const workbench = vi.fn(async () => {
      connectionId = "replacement";
      return {};
    });
    const client = {
      writable: () => true,
      snapshot: () => ({ connection: "ready", identity: { connectionId } }),
      workbench,
    } as unknown as HostClient;
    const result = await hostDesktopCommand(client, hostCommandError)("prepareCreator", {
      projectId: "p",
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "RESYNC_REQUIRED", submissionUnknown: true },
    });
    expect(workbench).toHaveBeenCalledOnce();
  });

  it("can reread hook settings without publishing their project rows as the workbench shell", async () => {
    const hooks = { path: "/hooks", external: false, revision: "v1", hooks: [], projects: [] };
    const workbench = vi
      .fn()
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValue(hooks);
    const publish = vi.fn();
    const command = hostDesktopCommand(
      {
        writable: () => true,
        snapshot: () => ({ connection: "ready", identity: { connectionId: "original" } }),
        workbench,
      } as unknown as HostClient,
      hostCommandError,
      publish,
    );
    const services = { command } as PlatformServices;
    await expect(call(services, "resources", { operation: "hooks" })).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(await call(services, "resources", { operation: "hooks" })).toEqual(hooks);
    expect(workbench).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(["processStart", "processSubmission"])(
    "never falls back to generic Main IPC for manage.%s",
    async (operation) => {
      const native = vi.fn(async () => ({ ok: true as const, value: null }));
      const host = vi.fn(async () => ({ ok: true, value: null }));
      const route = routeDesktopCommand(
        { command: native } as Pick<PlatformServices, "command">,
        host,
        () => true,
      );
      await route("manage", { operation });
      expect(host).toHaveBeenCalledTimes(1);
      expect(native).not.toHaveBeenCalled();
    },
  );
});

it("renders the Host pairing payload as a QR code in the shared client", async () => {
  const client = {
    writable: () => true,
    workbench: async () => ({
      payload: "https://synthetic.invalid/#invite=synthetic",
      expiresAt: Date.now() + 120000,
    }),
  } as unknown as HostClient;
  const command = hostDesktopCommand(client, hostCommandError);
  const result = await command("remoteControl", { operation: "pair", transport: "relay" });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Pairing failed");
  expect(result.value).toMatchObject({
    payload: "https://synthetic.invalid/#invite=synthetic",
    qr: expect.stringMatching(/^data:image\/png;base64,/),
  });
});

describe("scoped Settings capabilities and RPC routing (R4b)", () => {
  it("reads scopedSettingsCapabilities directly and never infers writability from writeMethods", () => {
    const client = {
      writable: (method: string) =>
        [
          "analytics.read",
          "desktop.command",
          "providers.read",
          "worktree.read",
          "trajectory.read",
        ].includes(method),
      scopedSettingsCapabilities: () => ({
        pages: ["appearance", "usage", "browser", "Labs"],
        writableOps: [],
      }),
    } as unknown as HostClient;

    const caps = hostPlatformCapabilities(client, undefined, "src-1", "settings");
    expect(caps?.settings).toEqual(["appearance", "usage", "browser", "Labs"]);
    expect(caps?.mutations).toBe(false);
    expect(caps?.library).toBe(false);
    expect(caps?.scopedSettings).toEqual({
      pages: ["appearance", "usage", "browser", "Labs"],
      writableOps: [],
    });
  });

  it("returns read-only fallback capabilities and refuses library writes when scopedSettingsCapabilities is absent even if library.command is writable", async () => {
    const workbench = vi.fn();
    const client = {
      writable: (method: string) =>
        ["desktop.command", "providers.read", "library.command"].includes(method),
      scopedSettingsCapabilities: () => undefined,
      workbench,
    } as unknown as HostClient;

    const caps = hostPlatformCapabilities(client, undefined, "src-1", "settings");
    expect(caps?.settings).toEqual(["appearance", "Labs"]);
    expect(caps?.mutations).toBe(false);
    expect(caps?.library).toBe(false);

    const routes = createWorkbenchRoutes(
      client,
      undefined,
      undefined,
      undefined,
      () => "src-1",
      "settings",
    );
    await expect(
      routes.call("library", { operation: "settings", key: "preventSleep", value: false }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(workbench).not.toHaveBeenCalled();
  });

  it("enforces exact 12-key library allowlist including busyEnter in scoped Settings", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown>; commandId?: string }> =
      [];
    const client = {
      writable: () => true,
      scopedSettingsCapabilities: () => ({
        pages: ["general", "appearance", "Labs"],
        writableOps: ["library.command.settings"],
      }),
      workbench: vi.fn(
        async (method: string, params: Record<string, unknown> = {}, commandId?: string) => {
          calls.push({ method, params, commandId });
          return {
            commandId,
            method,
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: {
              projects: {},
              threads: {},
              projectOrder: [],
              sidebarThreadOrder: [],
              sidebarRevision: 1,
              sections: [],
              settings: { busyEnter: "steer" },
            },
          };
        },
      ),
    } as unknown as HostClient;

    const routes = createWorkbenchRoutes(
      client,
      undefined,
      undefined,
      undefined,
      () => "src-1",
      "settings",
    );

    await expect(
      routes.call("library", { operation: "settings", key: "showInMenuBar", value: false }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(
      routes.call("library", { operation: "settings", key: "httpProxy", value: "http://evil" }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(calls).toHaveLength(0);

    await routes.call("library", { operation: "settings", key: "busyEnter", value: "steer" });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("library.command");
    expect(calls[0].params).toEqual({
      sourceId: "src-1",
      operation: "settings",
      key: "busyEnter",
      value: "steer",
    });
  });

  it("gates scoped Settings writes to writableOps, shapes worktreeSettings strictly, and blocks analytics.sync", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown>; commandId?: string }> =
      [];
    const client = {
      writable: () => true,
      scopedSettingsCapabilities: () => ({
        pages: ["general", "usage", "Worktrees", "providers", "trajectory"],
        writableOps: ["worktree.command.worktreeSettings", "providers.command.default"],
      }),
      workbench: vi.fn(
        async (method: string, params: Record<string, unknown> = {}, commandId?: string) => {
          calls.push({ method, params, commandId });
          if (method === "worktree.command") {
            return {
              commandId,
              method,
              admissionState: "accepted",
              submissionUnknown: false,
              receipt: { branchPrefix: params.branchPrefix },
            };
          }
          return { ok: true };
        },
      ),
    } as unknown as HostClient;

    const routes = createWorkbenchRoutes(
      client,
      undefined,
      undefined,
      undefined,
      () => "src-1",
      "settings",
    );

    await expect(routes.call("analytics", { operation: "sync" })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
    });
    await routes.call("analytics", { operation: "read" });
    expect(calls[0]).toEqual({ method: "analytics.read", params: {}, commandId: undefined });

    await expect(
      routes.call("providers", { operation: "save", provider: { id: "x", apiKey: "secret" } }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(
      routes.call("manage", { operation: "mcpSave", name: "evil", server: {} }),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });

    const receipt = await routes.call("workspace", {
      operation: "worktreeSettings",
      projectId: "proj-1",
      expectedRevision: 5,
      branchPrefix: "topic/",
      worktreeRoot: "/should-be-stripped",
      autoCleanup: true,
    });
    expect(receipt?.value).toEqual({ branchPrefix: "topic/" });
    expect(calls[1].method).toBe("worktree.command");
    expect(calls[1].params).toEqual({
      sourceId: "src-1",
      operation: "worktreeSettings",
      projectId: "proj-1",
      expectedRevision: 5,
      branchPrefix: "topic/",
    });
    expect(calls[1].commandId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps non-scoped Electron desktop capabilities unchanged", () => {
    const client = {
      writable: () => true,
      scopedSettingsCapabilities: () => ({ pages: ["appearance"], writableOps: [] }),
    } as unknown as HostClient;
    const desktop = {} as Parameters<typeof hostPlatformCapabilities>[1];
    const caps = hostPlatformCapabilities(client, desktop, "src-1");
    expect(caps?.native).toBe(true);
    expect(caps?.mutations).toBe(true);
    expect(caps?.library).toBe(true);
    expect(caps?.scopedSettings).toBeUndefined();
  });
});
