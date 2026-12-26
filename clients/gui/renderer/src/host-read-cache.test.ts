import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { createWorkbenchRoutes, hostDesktopCommand } from "./host-workbench.js";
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
});
