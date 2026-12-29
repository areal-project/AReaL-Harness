import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { createWorkbenchRoutes, hostDesktopCommand } from "./host-workbench.js";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import {
  configureHostReadCache,
  disposeHostReadCache,
  invalidateAllHostReadCaches,
} from "./host-read-cache.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createMockClient(
  workbenchImpl: (method: string, params?: Record<string, unknown>, commandId?: string) => unknown,
) {
  const identity = {
    hostId: "host-1",
    hostGeneration: "host-gen-1",
    connectionId: "conn-1",
    gatewayGeneration: "gw-1",
  };
  let serviceGeneration = "svc-gen-1";
  const workbench = vi.fn((method: string, params?: Record<string, unknown>, commandId?: string) =>
    Promise.resolve(workbenchImpl(method, params, commandId)),
  );
  const client = {
    snapshot: () => ({ connection: "ready", identity: { ...identity } }),
    writable: () => true,
    workbench,
  } as unknown as HostClient;
  configureHostReadCache(client, () => serviceGeneration);
  return {
    client,
    workbench,
    identity,
    setServiceGeneration(next: string) {
      serviceGeneration = next;
    },
  };
}

describe("host-read-cache single-flight dedup and invalidation", () => {
  it("shares worktree options per source root for three seconds and retries failures", async () => {
    vi.useFakeTimers();
    const mock = createMockClient(() => ({ branches: ["main"] }));
    const routes = createWorkbenchRoutes(
      mock.client,
      undefined,
      undefined,
      undefined,
      () => "source-1",
    );
    const read = (sourceRoot = "/repo") =>
      routes.call("workspace", { operation: "worktreeOptions", projectId: "p1", sourceRoot });
    await Promise.all([read(), read()]);
    await read();
    expect(mock.workbench).toHaveBeenCalledTimes(1);
    await read("/linked");
    expect(mock.workbench).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3001);
    mock.workbench.mockRejectedValueOnce(new Error("git failed"));
    await expect(read()).rejects.toThrow("git failed");
    await read();
    expect(mock.workbench).toHaveBeenCalledTimes(4);
    invalidateAllHostReadCaches(["workspace"]);
    await read();
    expect(mock.workbench).toHaveBeenCalledTimes(5);
    disposeHostReadCache(mock.client);
  });

  it("collapses concurrent catalog reads to 1 RPC and serves same-generation follow-ups within TTL", async () => {
    vi.useFakeTimers();
    let releaseSkills!: (value: unknown) => void;
    let releasePlugins!: (value: unknown) => void;
    const mock = createMockClient((method, params) => {
      if (method === "manage.read" && params?.operation === "skills") {
        return new Promise((resolve) => {
          releaseSkills = resolve;
        });
      }
      if (method === "plugins.read" && params?.operation === "plugins") {
        return new Promise((resolve) => {
          releasePlugins = resolve;
        });
      }
      if (method === "desktop.command" && params?.command === "resources") {
        return {
          data: [{ id: "s1", revision: "1" }],
          defaultSelection: [{ id: "s1", revision: "1" }],
        };
      }
      return { data: [] };
    });

    const routes = createWorkbenchRoutes(
      mock.client,
      undefined,
      undefined,
      undefined,
      () => "source-1",
    );
    const desktopCmd = hostDesktopCommand(
      mock.client,
      (_name, _params, error) => error,
      undefined,
      () => "source-1",
    );

    // 并发触发 4 次相同的 manage.read(skills) + 3 次相同的 plugins.read(plugins)
    const skillCalls = [
      routes.call("manage", { projectId: "p1", threadId: "t1", operation: "skills" }),
      routes.call("manage", { projectId: "p1", threadId: "t1", operation: "skills" }),
      routes.call("manage", { operation: "skills", threadId: "t1", projectId: "p1" }),
      routes.call("manage", { projectId: "p1", threadId: "t1", operation: "skills" }),
    ];
    const pluginCalls = [
      routes.call("manage", { projectId: "p1", operation: "plugins" }),
      routes.call("manage", { projectId: "p1", operation: "plugins" }),
      routes.call("manage", { projectId: "p1", operation: "plugins" }),
    ];

    expect(mock.workbench).toHaveBeenCalledTimes(2);
    releaseSkills({ data: [{ id: "skill-a", available: true }] });
    releasePlugins({ data: [{ id: "plugin-a", installed: true }] });

    const skillResults = await Promise.all(skillCalls);
    const pluginResults = await Promise.all(pluginCalls);
    for (const res of skillResults) {
      expect(res?.value).toEqual({ data: [{ id: "skill-a", available: true }] });
    }
    for (const res of pluginResults) {
      expect(res?.value).toEqual({ data: [{ id: "plugin-a", installed: true }] });
    }

    // 同一代际 TTL 内再次读取命中缓存，不再发 RPC。
    await routes.call("manage", { projectId: "p1", threadId: "t1", operation: "skills" });
    await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(mock.workbench).toHaveBeenCalledTimes(2);

    // Draft 请求的 resources:skills(includeDefaultSelection: true) 可满足随后 Active Thread 的普通 resources:skills。
    const draftRes = await desktopCmd("resources", {
      operation: "skills",
      scope: "project",
      projectId: "p1",
      includeDefaultSelection: true,
    });
    const threadRes = await desktopCmd("resources", {
      operation: "skills",
      scope: "project",
      projectId: "p1",
    });
    expect(draftRes.ok && threadRes.ok).toBe(true);
    expect(mock.workbench).toHaveBeenCalledTimes(3);

    // TTL 过期后自动重新读取。
    await vi.advanceTimersByTimeAsync(5001);
    const afterExpiry = routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(mock.workbench).toHaveBeenCalledTimes(4);
    releasePlugins({ data: [{ id: "plugin-b", installed: true }] });
    expect((await afterExpiry)?.value).toEqual({ data: [{ id: "plugin-b", installed: true }] });
    disposeHostReadCache(mock.client);
  });

  it("invalidates cached reads on generation change, reconnect, mutation, and manual refresh", async () => {
    const windowTarget = new EventTarget();
    vi.stubGlobal("window", windowTarget);
    let version = 1;
    const mock = createMockClient((method, _params, commandId) => {
      if (method === "plugins.command") {
        version += 1;
        return {
          commandId,
          method,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { ok: true },
        };
      }
      return { data: [{ version }] };
    });
    const routes = createWorkbenchRoutes(
      mock.client,
      undefined,
      undefined,
      undefined,
      () => "source-1",
    );

    const r1 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r1?.value).toEqual({ data: [{ version: 1 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(1);

    // 1) 同代际命中缓存
    const r2 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r2?.value).toEqual({ data: [{ version: 1 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(1);

    // 2) Core serviceGeneration 换代立即失效
    version = 2;
    mock.setServiceGeneration("svc-gen-2");
    const r3 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r3?.value).toEqual({ data: [{ version: 2 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(2);

    // 3) 显式写命令（plugins.command）立即失效
    await routes.call("manage", {
      projectId: "p1",
      operation: "pluginConfigure",
      id: "x",
      enabled: true,
      expectedRevision: 1,
    });
    const r4 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r4?.value).toEqual({ data: [{ version: 3 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(4);

    // 4) 重连（connectionId 变更）立即失效
    version = 4;
    mock.identity.connectionId = "conn-2";
    const r5 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r5?.value).toEqual({ data: [{ version: 4 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(5);

    // 5) 手动刷新事件立即失效
    version = 5;
    invalidateAllHostReadCaches(["plugins"]);
    const r6 = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(r6?.value).toEqual({ data: [{ version: 5 }] });
    expect(mock.workbench).toHaveBeenCalledTimes(6);

    disposeHostReadCache(mock.client);
  });

  it("never masks or caches RPC errors across concurrent callers", async () => {
    let fail = true;
    const mock = createMockClient(() => {
      if (fail) return Promise.reject(new Error("HOST_FAILED"));
      return { data: [{ id: "recovered" }] };
    });
    const routes = createWorkbenchRoutes(
      mock.client,
      undefined,
      undefined,
      undefined,
      () => "source-1",
    );

    const p1 = routes.call("manage", { projectId: "p1", operation: "pluginMcp" });
    const p2 = routes.call("manage", { projectId: "p1", operation: "pluginMcp" });
    await expect(p1).rejects.toThrow("HOST_FAILED");
    await expect(p2).rejects.toThrow("HOST_FAILED");
    expect(mock.workbench).toHaveBeenCalledTimes(1);

    // 失败不得缓存：下次重试应正常发往 Host。
    fail = false;
    const recovered = await routes.call("manage", { projectId: "p1", operation: "pluginMcp" });
    expect(recovered?.value).toEqual({ data: [{ id: "recovered" }] });
    expect(mock.workbench).toHaveBeenCalledTimes(2);
    disposeHostReadCache(mock.client);
  });

  it("never TTL-caches fulfilled plugins.read responses carrying non-empty errors", async () => {
    vi.useFakeTimers();
    let degraded = true;
    const mock = createMockClient(() =>
      degraded
        ? { data: [{ id: "p-old" }], marketplaces: [], errors: ["catalog entry broken"] }
        : { data: [{ id: "p-ok" }], marketplaces: [], errors: [] },
    );
    const routes = createWorkbenchRoutes(
      mock.client,
      undefined,
      undefined,
      undefined,
      () => "source-1",
    );

    const first = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(first?.value).toMatchObject({ errors: ["catalog entry broken"] });
    expect(mock.workbench).toHaveBeenCalledTimes(1);

    // 恢复后立即重读必须命中 Host 而不是在 5s TTL 内返回带 errors 的旧结果。
    degraded = false;
    const second = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(second?.value).toEqual({ data: [{ id: "p-ok" }], marketplaces: [], errors: [] });
    expect(mock.workbench).toHaveBeenCalledTimes(2);

    // 无 errors 的正常响应仍按 5s TTL 命中缓存。
    const third = await routes.call("manage", { projectId: "p1", operation: "plugins" });
    expect(third?.value).toEqual({ data: [{ id: "p-ok" }], marketplaces: [], errors: [] });
    expect(mock.workbench).toHaveBeenCalledTimes(2);
    disposeHostReadCache(mock.client);
  });

  it("isolates cache entries by threadId and worktree execution target in createHostReadServices", async () => {
    let activeWorktreeResult = "from-wt1";
    const workbenchCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const services = createHostReadServices(undefined, {
      origin: "areal-ui://app",
      bootstrap: async () => {
        throw Error("Unexpected bootstrap");
      },
      transport: async () => ({
        identity: {
          hostId: "host-1",
          hostGeneration: "host-gen-1",
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
          writeMethods: ["desktop.command", "plugins.read", "manage.read", "project.models"],
        },
        transport: {
          close() {},
          async request(method, params, context) {
            if (method === "shell.subscribe") {
              return {
                connectionId: "conn-1",
                gatewayGeneration: "gw-1",
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: "p1",
                      workspace: "/repo",
                      projectless: false,
                      state: "ready",
                      serviceGeneration: "g-main",
                      summaries: { state: "fresh", items: [] },
                      attention: { state: "unknown" },
                    },
                    {
                      projectId: "h-wt1",
                      logicalProjectId: "p1",
                      workspace: "/repo-wt1",
                      projectless: false,
                      state: "ready",
                      serviceGeneration: "g-wt1",
                      worktree: {
                        state: "ready",
                        directory: "/repo-wt1",
                        checkoutRoot: "/repo-wt1",
                        branch: "wt-1",
                        base: "main",
                        sourceRoot: "/repo",
                        requestId: "req-1",
                        automatic: true,
                      },
                      summaries: {
                        state: "fresh",
                        items: [{ id: "t1", desktop: { archived: false } }],
                      },
                      attention: { state: "unknown" },
                    },
                    {
                      projectId: "h-wt2",
                      logicalProjectId: "p1",
                      workspace: "/repo-wt2",
                      projectless: false,
                      state: "ready",
                      serviceGeneration: "g-wt2",
                      worktree: {
                        state: "ready",
                        directory: "/repo-wt2",
                        checkoutRoot: "/repo-wt2",
                        branch: "wt-2",
                        base: "main",
                        sourceRoot: "/repo",
                        requestId: "req-2",
                        automatic: true,
                      },
                      summaries: {
                        state: "fresh",
                        items: [{ id: "t2", desktop: { archived: false } }],
                      },
                      attention: { state: "unknown" },
                    },
                  ],
                  navigation: [],
                },
              };
            }
            if (method === "session.open") {
              const targetProjectId = context?.projectId ?? "p1";
              return {
                connectionId: "conn-1",
                gatewayGeneration: "gw-1",
                projectId: targetProjectId,
                serviceGeneration: context?.serviceGeneration ?? "g-main",
                subscriptionId: `${targetProjectId}:${String(params.threadId)}`,
                sequence: 0,
                threadId: params.threadId,
                view: "conversation",
                snapshot: { thread: { id: params.threadId, turns: [] } },
              };
            }
            return { closed: true };
          },
          async write(method, params) {
            if (method === "project.models") return { models: [], features: {} };
            workbenchCalls.push({ method, params: params as Record<string, unknown> });
            return { data: [{ source: activeWorktreeResult }], branch: activeWorktreeResult };
          },
        },
      }),
    });
    try {
      await vi.waitFor(async () => expect((await services.snapshot()).projects).toHaveLength(1));

      // 切到工作树 t1（h-wt1）并执行只读请求（含省略 threadId 与显式携带 threadId）。
      await services.reads!.selectSession({ projectId: "p1", threadId: "t1" });
      activeWorktreeResult = "from-wt1";
      const t1Plugins = await services.workbench!.call("manage", {
        projectId: "p1",
        operation: "plugins",
      });
      const t1Skills = await services.workbench!.call("manage", {
        projectId: "p1",
        threadId: "t1",
        operation: "skills",
      });
      const t1Info = await services.command("workspace", {
        projectId: "p1",
        threadId: "t1",
        operation: "info",
      } as Parameters<typeof services.command>[1]);
      expect(t1Plugins?.value).toMatchObject({ data: [{ source: "from-wt1" }] });
      expect(t1Skills?.value).toMatchObject({ data: [{ source: "from-wt1" }] });
      expect(t1Info).toMatchObject({ ok: true, value: { branch: "from-wt1" } });

      // 切到工作树 t2（h-wt2）：绝不能复用到 t1 的缓存结果（必须重新发 RPC）。
      await services.reads!.selectSession({ projectId: "p1", threadId: "t2" });
      activeWorktreeResult = "from-wt2";
      const t2Plugins = await services.workbench!.call("manage", {
        projectId: "p1",
        operation: "plugins",
      });
      const t2Skills = await services.workbench!.call("manage", {
        projectId: "p1",
        threadId: "t2",
        operation: "skills",
      });
      const t2Info = await services.command("workspace", {
        projectId: "p1",
        threadId: "t2",
        operation: "info",
      } as Parameters<typeof services.command>[1]);
      expect(t2Plugins?.value).toMatchObject({ data: [{ source: "from-wt2" }] });
      expect(t2Skills?.value).toMatchObject({ data: [{ source: "from-wt2" }] });
      expect(t2Info).toMatchObject({ ok: true, value: { branch: "from-wt2" } });
      expect(workbenchCalls.filter((c) => c.method === "plugins.read")).toHaveLength(2);
      expect(workbenchCalls.filter((c) => c.method === "manage.read")).toHaveLength(2);
      expect(workbenchCalls.filter((c) => c.method === "desktop.command")).toHaveLength(2);
    } finally {
      disposeHostReadServices(services);
    }
  });
});
