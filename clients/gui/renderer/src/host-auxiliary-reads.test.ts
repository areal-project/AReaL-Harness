import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient, ShellProject } from "@areal/client";
import {
  modelServiceObserved,
  readAttentionDetail,
  refreshInspections,
  refreshModelCatalogs,
} from "./host-auxiliary-reads.js";

afterEach(() => vi.useRealTimers());

describe("model catalog refresh", () => {
  it("drops a late reply when the original project was removed", async () => {
    let reply!: (value: unknown) => void;
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "c" } }),
      query: () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    } as unknown as HostClient;
    const catalogs = new Map();
    refreshModelCatalogs(client, [{ projectId: "gone", state: "ready" }], catalogs, () => {});
    refreshModelCatalogs(client, [], catalogs, () => {});
    reply({ models: [{ modelId: "stale" }] });
    await Promise.resolve();
    expect(catalogs.has("gone")).toBe(false);
  });

  it("leaves room for foreground work while loading multiple project catalogs", async () => {
    const pending: ((value: unknown) => void)[] = [];
    const query = vi.fn(() => new Promise((resolve) => pending.push(resolve)));
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query,
    } as unknown as HostClient;
    const projects = Array.from({ length: 20 }, (_, i) => ({
      projectId: `project-${i}`,
      state: "stopped",
    }));
    const catalogs = new Map();
    const refresh = () => refreshModelCatalogs(client, projects, catalogs, refresh);
    refresh();
    refresh();
    expect(query).toHaveBeenCalledTimes(2);
    pending[0]({ models: [] });
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    expect(query).toHaveBeenLastCalledWith("project.models", "project-2", {});
  });

  it("reads a stopped project's model catalog without a Core generation", async () => {
    const query = vi.fn().mockResolvedValue({ models: [{ modelId: "saved" }] });
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query,
    } as unknown as HostClient;
    const catalogs = new Map();
    refreshModelCatalogs(
      client,
      [
        { projectId: "cold", state: "stopped" },
        { projectId: "unpublished", state: "legacyPending" },
      ],
      catalogs,
      () => {},
    );
    await vi.waitFor(() =>
      expect(catalogs.get("cold")?.value?.models).toEqual([{ modelId: "saved" }]),
    );
    expect(query).toHaveBeenCalledExactlyOnceWith("project.models", "cold", {});
  });

  it("keeps cached catalog values across serviceGeneration transitions on the same connection", async () => {
    const pending: ((value: unknown) => void)[] = [];
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query: () => new Promise((resolve) => pending.push(resolve)),
    } as unknown as HostClient;
    const catalogs = new Map<
      string,
      { identity: string; scope?: string; connectionId?: string; value?: Record<string, unknown> }
    >();
    refreshModelCatalogs(
      client,
      [{ projectId: "host", state: "stopped" }] as unknown as ShellProject[],
      catalogs,
      () => {},
    );
    pending[0]({ models: [{ modelId: "saved" }] });
    await Promise.resolve();
    expect(catalogs.get("host")?.value?.models).toEqual([{ modelId: "saved" }]);

    refreshModelCatalogs(
      client,
      [
        { projectId: "host", state: "ready", serviceGeneration: "gen-1" },
      ] as unknown as ShellProject[],
      catalogs,
      () => {},
    );
    expect(catalogs.get("host")?.value?.models).toEqual([{ modelId: "saved" }]);
    pending[1]({ models: [{ modelId: "live" }] });
    await Promise.resolve();
    expect(catalogs.get("host")?.value?.models).toEqual([{ modelId: "live" }]);
  });
  it("refreshes a project catalog when another client changes its revision", async () => {
    const pending: ((value: unknown) => void)[] = [];
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query: () => new Promise((resolve) => pending.push(resolve)),
    } as unknown as HostClient;
    const catalogs = new Map<string, { identity: string; value?: Record<string, unknown> }>();
    const project = {
      projectId: "host",
      state: "ready",
      serviceGeneration: "generation",
      modelCatalogRevision: "1",
    };
    const refresh = (revision: string) =>
      refreshModelCatalogs(
        client,
        [{ ...project, modelCatalogRevision: revision }] as unknown as ShellProject[],
        catalogs,
        () => {},
      );
    refresh("1");
    refresh("2");
    expect(pending).toHaveLength(2);
    pending[1]({ models: ["new"] });
    await Promise.resolve();
    pending[0]({ models: ["old"] });
    await Promise.resolve();
    expect(catalogs.get("host")?.value).toEqual({ models: ["new"] });
  });

  it("refreshes a cold project when Host publishes a provider revision", async () => {
    const query = vi.fn().mockResolvedValue({ models: [{ modelId: "saved" }] });
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query,
    } as unknown as HostClient;
    const catalogs = new Map();
    const projects = [{ projectId: "cold", state: "stopped" }];
    refreshModelCatalogs(client, projects, catalogs, () => {}, "initial");
    await Promise.resolve();
    query.mockResolvedValue({ models: [{ modelId: "updated" }] });
    refreshModelCatalogs(client, projects, catalogs, () => {}, "changed");
    await vi.waitFor(() =>
      expect(catalogs.get("cold")?.value?.models).toEqual([{ modelId: "updated" }]),
    );
    refreshModelCatalogs(client, projects, catalogs, () => {}, "changed");
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith("project.models", "cold", {});
  });

  it("retries a failed read after the back-off instead of keeping the generation empty", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let fail = true;
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
      query: async () => {
        calls++;
        if (fail) throw new Error("backend unavailable");
        return { models: [], profiles: [{ id: "profile" }] };
      },
    } as unknown as HostClient;
    const projects = [
      { projectId: "host", state: "ready", serviceGeneration: "generation" },
    ] as unknown as ShellProject[];
    const catalogs = new Map<string, { identity: string; value?: Record<string, unknown> }>();
    const refresh = () => refreshModelCatalogs(client, projects, catalogs, refresh);
    refresh();
    await vi.advanceTimersByTimeAsync(0);
    refresh();
    refresh();
    expect(calls).toBe(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    expect(catalogs.get("host")?.value).toMatchObject({ profiles: [{ id: "profile" }] });
    // 模型服务设置的应用状态变了：同一代也重读，重读期间旧目录还在；状态没变不重读。
    const status = (applied: boolean) => ({
      revision: "r",
      projects: [{ projectId: "p", applied }],
    });
    modelServiceObserved(client, status(false));
    modelServiceObserved(client, status(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    modelServiceObserved(client, status(true));
    expect(catalogs.get("host")?.value).toMatchObject({ profiles: [{ id: "profile" }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);
  });
});

it("retries a failed configuration inspection for the same revision", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
    workbench: async () => {
      if (++calls === 1) throw new Error("busy");
      return { modelName: "legacy-alpha" };
    },
  } as unknown as HostClient;
  const projects = [
    {
      id: "p",
      state: {
        connected: true,
        threads: {
          t: { desktop: { configuration: { revision: 2, defaultModelRevision: "original" } } },
        },
      },
    },
  ];
  const inspections = new Map<string, { identity: string; value?: Record<string, unknown> }>();
  const refresh = () => refreshInspections(client, projects as never, inspections, refresh);
  refresh();
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls).toBe(2);
  expect(inspections.get("p:t")?.value).toEqual({ modelName: "legacy-alpha" });
});

it("does not install an inspection from an older revision or connection", async () => {
  let connectionId = "first";
  const replies: ((value: unknown) => void)[] = [];
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId } }),
    workbench: () => new Promise((resolve) => replies.push(resolve)),
  } as unknown as HostClient;
  const project = {
    id: "p",
    core: { serviceGeneration: "g" },
    state: { connected: true, threads: { t: { desktop: { configuration: { revision: 1 } } } } },
  };
  const inspections = new Map<
    string,
    { identity: string; scope?: string; value?: Record<string, unknown> }
  >();
  const refresh = () => refreshInspections(client, [project] as never, inspections, () => {});
  refresh();
  project.state.threads.t.desktop.configuration.revision = 2;
  refresh();
  connectionId = "second";
  refresh();
  replies[0]({ modelName: "old revision" });
  replies[1]({ modelName: "old connection" });
  replies[2]({ modelName: "current" });
  await Promise.resolve();
  expect(inspections.get("p:t")?.value).toEqual({ modelName: "current" });
});

it("bounds background inspections so history cannot exhaust Host command admission", async () => {
  const replies: ((value: unknown) => void)[] = [];
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
    workbench: () => new Promise((resolve) => replies.push(resolve)),
  } as unknown as HostClient;
  const projects = [
    {
      id: "p",
      state: {
        connected: true,
        threads: Object.fromEntries(
          Array.from({ length: 40 }, (_, i) => [
            `t${i}`,
            { desktop: { configuration: { revision: 1 } } },
          ]),
        ),
      },
    },
  ];
  const inspections = new Map<
    string,
    { identity: string; scope?: string; value?: Record<string, unknown> }
  >();
  const refresh = () => refreshInspections(client, projects as never, inspections, refresh);
  refresh();
  expect(replies).toHaveLength(2);
  for (let i = 0; i < 40; i++) {
    replies[i]({ modelName: "model" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(replies.length - i - 1).toBeLessThanOrEqual(2);
  }
  expect(inspections.size).toBe(40);
  expect([...inspections.values()].every((entry) => entry.value?.modelName === "model")).toBe(true);
});

it("drops stale features and profiles when Core serviceGeneration changes on the same connection", async () => {
  const replies: ((value: unknown) => void)[] = [];
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "same-socket" } }),
    query: () => new Promise((resolve) => replies.push(resolve)),
  } as unknown as HostClient;
  const catalogs = new Map<
    string,
    { identity: string; scope?: string; connectionId?: string; value?: Record<string, unknown> }
  >();
  refreshModelCatalogs(
    client,
    [{ projectId: "p1", state: "ready", serviceGeneration: "gen-1" }],
    catalogs,
    () => {},
  );
  replies[0]({
    models: [{ providerId: "fixture", modelId: "m1" }],
    profiles: [{ id: "p-old", revision: "r1" }],
    features: { permissionPresets: true, permissionFullAccess: true },
  });
  await Promise.resolve();
  expect(catalogs.get("p1")?.value?.features).toEqual({
    permissionPresets: true,
    permissionFullAccess: true,
  });

  // Core 换代（gen-2）但 socket 未变：模型列表可暂留不闪烁，但旧代 features 与 profiles 必须清空等待新代确认。
  refreshModelCatalogs(
    client,
    [{ projectId: "p1", state: "ready", serviceGeneration: "gen-2" }],
    catalogs,
    () => {},
  );
  expect(catalogs.get("p1")?.value?.models).toEqual([{ providerId: "fixture", modelId: "m1" }]);
  expect(catalogs.get("p1")?.value?.features).toBeUndefined();
  expect(catalogs.get("p1")?.value?.profiles).toBeUndefined();

  replies[1]({
    models: [{ providerId: "fixture", modelId: "m1" }],
    profiles: [{ id: "p-new", revision: "r2" }],
    features: { permissionPresets: true, permissionFullAccess: false },
  });
  await Promise.resolve();
  expect(catalogs.get("p1")?.value?.features).toEqual({
    permissionPresets: true,
    permissionFullAccess: false,
  });
});

it("prioritizes the active project and bounds rapid sweeping across 16 projects to one priority slot", async () => {
  const calls: string[] = [];
  const pending = new Map<string, (value: unknown) => void>();
  let inFlight = 0;
  let maxInFlight = 0;
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
    query: vi.fn((_method: string, projectId: string) => {
      calls.push(projectId);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) =>
        pending.set(projectId, (value) => {
          inFlight--;
          resolve(value);
        }),
      );
    }),
  } as unknown as HostClient;
  const projects = Array.from({ length: 16 }, (_, i) => ({
    projectId: `project-${i}`,
    state: "ready",
    serviceGeneration: `gen-${i}`,
  }));
  const catalogs = new Map();
  let currentActive = "project-15";
  const publish = () =>
    refreshModelCatalogs(client, projects, catalogs, publish, undefined, currentActive);

  // Active project #15 is fetched first even though it sits at the end of the 16-project array.
  publish();
  expect(calls).toEqual(["project-15", "project-0"]);
  expect(inFlight).toBe(2);

  // Rapidly sweeping across remaining active projects while 2 background slots are occupied
  // starts at most 1 bounded priority slot (total concurrent <= 3) and queues the latest selection.
  for (let i = 14; i >= 3; i--) {
    currentActive = `project-${i}`;
    publish();
  }
  expect(maxInFlight).toBeLessThanOrEqual(3);
  expect(calls).toEqual(["project-15", "project-0", "project-14"]);

  // Once the priority flight (#14) settles, the latest queued active selection (#3) runs next.
  pending.get("project-14")?.({ models: [{ modelId: "m14" }] });
  await vi.waitFor(() => expect(calls).toContain("project-3"));
  expect(calls[3]).toBe("project-3");
  expect(maxInFlight).toBeLessThanOrEqual(3);
});

it("drops stale features across serviceGeneration wake-up and retries immediately when project becomes ready", async () => {
  vi.useFakeTimers();
  let shouldFail = false;
  const replies: Array<(value: unknown) => void> = [];
  let queryCalls = 0;
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "same-socket" } }),
    query: vi.fn(() => {
      queryCalls++;
      if (shouldFail) {
        return Promise.reject(
          Object.assign(new Error("scheduleHostUnavailable"), { code: "scheduleHostUnavailable" }),
        );
      }
      return new Promise((resolve) => replies.push(resolve));
    }),
  } as unknown as HostClient;
  const catalogs = new Map<
    string,
    { identity: string; scope?: string; connectionId?: string; value?: Record<string, unknown> }
  >();
  refreshModelCatalogs(
    client,
    [{ projectId: "cindy", state: "ready", serviceGeneration: "gen-1" }],
    catalogs,
    () => {},
    undefined,
    "cindy",
  );
  replies[0]({
    models: [{ providerId: "fixture", modelId: "m1" }],
    profiles: [{ id: "p-1", revision: "r1" }],
    features: { forkPreview: true, permissionFullAccess: true },
  });
  await Promise.resolve();
  expect(catalogs.get("cindy")?.value?.features).toEqual({
    forkPreview: true,
    permissionFullAccess: true,
  });

  // Cold wake-up with new generation: never carry partial or stale features across generations.
  shouldFail = true;
  refreshModelCatalogs(
    client,
    [{ projectId: "cindy", state: "starting", serviceGeneration: "gen-2" }],
    catalogs,
    () => {},
    undefined,
    "cindy",
  );
  expect(catalogs.get("cindy")?.value?.models).toEqual([{ providerId: "fixture", modelId: "m1" }]);
  expect(catalogs.get("cindy")?.value?.features).toBeUndefined();
  expect(catalogs.get("cindy")?.value?.profiles).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(queryCalls).toBe(2);

  // Immediately retries when project state transitions to "ready" (without waiting 1000ms backoff).
  shouldFail = false;
  refreshModelCatalogs(
    client,
    [{ projectId: "cindy", state: "ready", serviceGeneration: "gen-2" }],
    catalogs,
    () => {},
    undefined,
    "cindy",
  );
  expect(queryCalls).toBe(3);
  replies[1]({
    models: [{ providerId: "fixture", modelId: "m1" }],
    features: { forkPreview: false, permissionFullAccess: false },
  });
  await Promise.resolve();
  expect(catalogs.get("cindy")?.value?.features).toEqual({
    forkPreview: false,
    permissionFullAccess: false,
  });
});

it("reassembles multi-byte attention details across more than 64 pages without silent truncation", async () => {
  const payload = {
    tool: "edit_files",
    generation: null,
    effectiveArguments: {
      files: [
        { path: "book.json", text: `开头—${"绘本".repeat(500)}—结尾` },
        { path: "objects.json", text: "对象".repeat(300) },
      ],
    },
    effectivePermissions: { rememberAllowed: true },
    questions: [],
  };
  const encoded = JSON.stringify(payload);
  const encoder = new TextEncoder();
  const totalBytes = encoder.encode(encoded).length;
  // 按 20 字符切分（超过 64 页且包含多字节中文字符）以验证无 64 页上限截断与 UTF-8 offset 校验。
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length; i += 20) chunks.push(encoded.slice(i, i + 20));
  expect(chunks.length).toBeGreaterThan(64);
  const offsets: number[] = [];
  let acc = 0;
  for (const chunk of chunks) {
    offsets.push(acc);
    acc += encoder.encode(chunk).length;
  }
  const client = {
    query: async (_method: string, _project: string, params: { cursor?: string }) => {
      const idx = params.cursor ? Number(params.cursor) : 0;
      const last = idx === chunks.length - 1;
      return {
        status: "pending",
        expiresAt: 4_000_000_000,
        argumentsDigest: "digest-1",
        review: {
          encoding: "json-utf8",
          offset: offsets[idx],
          totalBytes,
          chunk: chunks[idx],
        },
        complete: last,
        nextCursor: last ? null : String(idx + 1),
        reviewToken: last ? "tok-final" : null,
      };
    },
  } as unknown as HostClient;

  const detail = await readAttentionDetail(client, "p1", {
    threadId: "t1",
    turnId: "turn1",
    interactionId: "req1",
  });
  expect(detail.reviewToken).toBe("tok-final");
  expect(detail.argumentsDigest).toBe("digest-1");
  expect(detail.body?.effectiveArguments).toEqual(payload.effectiveArguments);
});

it("rejects discontinuous offsets when paging attention details", async () => {
  const client = {
    query: async () => ({
      review: { encoding: "json-utf8", offset: 12, totalBytes: 24, chunk: "partial" },
      complete: false,
      nextCursor: "next",
      reviewToken: null,
    }),
  } as unknown as HostClient;
  await expect(
    readAttentionDetail(client, "p1", {
      threadId: "t1",
      turnId: "turn1",
      interactionId: "req1",
    }),
  ).rejects.toThrow("审批详情分片不连续");
});

it("backs off and resumes from the signed cursor when attention.read hits LIMIT_EXCEEDED", async () => {
  vi.useFakeTimers();
  const payload = {
    tool: "edit_files",
    generation: null,
    effectiveArguments: { path: "book.json", text: "rate-limited-body" },
    effectivePermissions: { rememberAllowed: true },
    questions: [],
  };
  const encoded = JSON.stringify(payload);
  const split = Math.floor(encoded.length / 2);
  const encoder = new TextEncoder();
  const firstChunk = encoded.slice(0, split);
  const secondChunk = encoded.slice(split);
  const totalBytes = encoder.encode(encoded).length;
  const secondOffset = encoder.encode(firstChunk).length;
  const seenCursors: Array<string | undefined> = [];
  let throttledOnce = false;
  const client = {
    query: async (_method: string, _project: string, params: { cursor?: string }) => {
      seenCursors.push(params.cursor);
      if (!params.cursor) {
        return {
          status: "pending",
          expiresAt: 4_000_000_000,
          argumentsDigest: "digest-rl",
          review: { encoding: "json-utf8", offset: 0, totalBytes, chunk: firstChunk },
          complete: false,
          nextCursor: "signed-cursor-1",
          reviewToken: null,
        };
      }
      if (!throttledOnce) {
        throttledOnce = true;
        throw Object.assign(new Error("Rate limited"), { code: "LIMIT_EXCEEDED" });
      }
      return {
        status: "pending",
        expiresAt: 4_000_000_000,
        argumentsDigest: "digest-rl",
        review: { encoding: "json-utf8", offset: secondOffset, totalBytes, chunk: secondChunk },
        complete: true,
        nextCursor: null,
        reviewToken: "tok-rl",
      };
    },
  } as unknown as HostClient;

  const pending = readAttentionDetail(client, "p1", {
    threadId: "t1",
    turnId: "turn1",
    interactionId: "req-rl",
  });
  await vi.advanceTimersByTimeAsync(250);
  const detail = await pending;
  expect(detail.reviewToken).toBe("tok-rl");
  expect(detail.body?.effectiveArguments).toEqual(payload.effectiveArguments);
  // 限流重试必须沿当前签名游标继续，而不是退回第 0 页。
  expect(seenCursors).toEqual([undefined, "signed-cursor-1", "signed-cursor-1"]);
});

it("stops inspecting archived threads even before the archive projection arrives", async () => {
  vi.useFakeTimers();
  const workbench = vi.fn(async () => {
    throw Object.assign(new Error("THREAD_ARCHIVED: history is readable"), {
      code: "COMMAND_FAILED",
    });
  });
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "connection" } }),
    workbench,
  } as unknown as HostClient;
  const configuration = { revision: 2 };
  const projects = [
    {
      id: "p",
      state: {
        connected: true,
        threads: {
          stale: { desktop: { configuration } },
          closed: { desktop: { configuration, archived: true } },
        },
      },
    },
  ];
  const inspections = new Map();
  const refresh = () => refreshInspections(client, projects as never, inspections, refresh);
  refresh();
  await vi.advanceTimersByTimeAsync(95000);
  expect(workbench).toHaveBeenCalledTimes(1);
  expect(workbench).toHaveBeenCalledWith(
    "desktop.command",
    expect.objectContaining({ request: expect.objectContaining({ threadId: "stale" }) }),
  );
});

describe("foreground catalog recovery", () => {
  const projects = ["first", "other"].map((projectId) => ({
    projectId,
    state: "ready",
    serviceGeneration: "g1",
  }));
  const unavailable = { models: [{ available: false, availability: "unavailable" }] };
  function fixture() {
    vi.useFakeTimers();
    const query = vi.fn().mockResolvedValue(unavailable);
    const connection = { connection: "ready", identity: { connectionId: "c1" } };
    const client = { snapshot: () => connection, query } as unknown as HostClient;
    const catalogs = new Map();
    let active = "first";
    const refresh = () =>
      refreshModelCatalogs(client, projects, catalogs, refresh, undefined, active);
    refresh();
    return {
      query,
      connection,
      catalogs,
      select: (id: string) => {
        active = id;
        refresh();
      },
    };
  }
  it("keeps an unavailable response visible and only rechecks the selected catalog", async () => {
    const { query, catalogs } = fixture();
    await vi.advanceTimersByTimeAsync(0);
    expect(catalogs.get("first").value).toEqual(unavailable);
    expect(catalogs.get("first").failed).not.toBe(true);
    query.mockResolvedValue({ models: [{ available: true }] });
    await vi.advanceTimersByTimeAsync(30000);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith("project.models", "first", {});
    expect(catalogs.get("first").value.models[0].available).toBe(true);
  });
  it("bounds rechecks and cancels the old selection on a project switch", async () => {
    const { query, select } = fixture();
    await vi.advanceTimersByTimeAsync(0);
    select("other");
    await vi.advanceTimersByTimeAsync(60000);
    expect(query.mock.calls.map((call) => call[1])).toEqual(["first", "other", "other", "other"]);
  });
  it("drops late success after disconnection without scheduling offline reads", async () => {
    const { connection, catalogs, query } = fixture();
    connection.connection = "offline";
    await vi.advanceTimersByTimeAsync(60000);
    expect(catalogs.get("first")?.value).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
  });
});

it.each(["first settings visit", "explicit recheck"])(
  "refreshes a blocked offline draft on %s without a revision change",
  async (mode) => {
    const { draftModelSelection } = await import("./lib/draftModelSelection.js");
    const { createWorkbenchRoutes } = await import("./host-workbench.js");
    vi.useFakeTimers();
    let locked = true;
    const query = vi.fn(async () => ({
      models: [
        { providerId: "other", modelId: "ok", available: true },
        {
          providerId: "p",
          modelId: "m",
          available: !locked,
          credentialState: locked ? "unavailable" : "available",
          unavailableReason: locked ? "storageLocked" : undefined,
        },
      ],
    }));
    const client = {
      snapshot: () => ({ connection: "ready", identity: { connectionId: "c" } }),
      query,
      writable: () => true,
      workbench: async () => observation,
    } as unknown as HostClient;
    const catalogs = new Map();
    const refresh = () =>
      refreshModelCatalogs(client, [{ projectId: "offline", state: "stopped" }], catalogs, refresh);
    const blocked = () =>
      draftModelSelection(
        { state: { connected: false }, models: catalogs.get("offline").value.models },
        undefined,
        "p/m",
        {},
      ).credentialBlock;
    const observation = { revision: "same", credentialStates: { p: "available" }, projects: [] };
    const routes = createWorkbenchRoutes(client, undefined, undefined, undefined, () => "source");
    if (mode === "explicit recheck") await routes.call("providers", { operation: "list" });
    refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked()).toBeTruthy();
    locked = false;
    await routes.call("providers", { operation: "list", recheck: mode === "explicit recheck" });
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked()).toBeUndefined();
    await routes.call("providers", { operation: "list" });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith("project.models", "offline", {});
  },
);

it("coalesces rapid modelCatalogRevision bursts on an already-live catalog into 1 trailing RPC while keeping provider/generation changes immediate", async () => {
  vi.useFakeTimers();
  const query = vi.fn(async () => ({
    models: [{ providerId: "fixture", modelId: "m1", available: true }],
    features: { conversation: true },
  }));
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "c1" } }),
    query,
  } as unknown as HostClient;
  const catalogs = new Map();
  let revision = "conn:0:1:1";
  let providerRevision = "prov-1";
  let serviceGeneration = "gen-1";
  const refresh = () =>
    refreshModelCatalogs(
      client,
      [
        {
          projectId: "demo",
          state: "ready",
          serviceGeneration,
          modelCatalogRevision: revision,
        },
      ],
      catalogs,
      refresh,
      providerRevision,
      "demo",
    );

  // 首次加载立即发出 1 次 project.models。
  refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(query).toHaveBeenCalledTimes(1);

  // 模拟连续发送期间 modelCatalogRevision 快速抖动 4 次：不得立即打爆 project.models。
  for (const nextRev of ["conn:1:1:1", "conn:1:2:1", "conn:2:2:1", "conn:2:3:1"]) {
    revision = nextRev;
    refresh();
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(query).toHaveBeenCalledTimes(1);

  // 静默尾合并窗口结束后仅补发 1 次最新修订的 project.models。
  await vi.advanceTimersByTimeAsync(400);
  expect(query).toHaveBeenCalledTimes(2);

  // providerRevision 或 serviceGeneration 变化仍必须立即重读（0ms 延迟）。
  providerRevision = "prov-2";
  refresh();
  expect(query).toHaveBeenCalledTimes(3);

  await vi.advanceTimersByTimeAsync(0);
  serviceGeneration = "gen-2";
  refresh();
  expect(query).toHaveBeenCalledTimes(4);
});

it("does not starve a pending revision read under continuous identical notifications and enforces bounded maxWait", async () => {
  vi.useFakeTimers();
  const query = vi.fn(async () => ({
    models: [{ providerId: "fixture", modelId: "m1", available: true }],
    features: { conversation: true },
  }));
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "c1" } }),
    query,
  } as unknown as HostClient;
  const catalogs = new Map();
  let revision = "r1";
  const refresh = () =>
    refreshModelCatalogs(
      client,
      [
        {
          projectId: "demo",
          state: "ready",
          serviceGeneration: "gen-1",
          modelCatalogRevision: revision,
        },
      ],
      catalogs,
      refresh,
      "prov-1",
      "demo",
    );

  // 首次加载立即完成 r1。
  refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(query).toHaveBeenCalledTimes(1);

  // 切到稳定修订 r2 后，每 100ms 持续收到相同的 r2 通知（共 21 次 / 2100ms）：
  // 计时器不得被重复重置，应在 400ms 时如期发出读取。
  revision = "r2";
  refresh();
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(100);
    refresh();
  }
  expect(query).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(0);

  // 即使修订每 100ms 持续递增，也必须在 maxWait（1000ms）内强制发出读取，绝不无限饿死。
  for (let step = 3; step <= 13; step += 1) {
    revision = `r${step}`;
    refresh();
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(query).toHaveBeenCalledTimes(3);
});

it("preserves maxWait deadline until async scheduled publish actually dispatches under 100ms advancing shell events", async () => {
  vi.useFakeTimers();
  const callTimes: number[] = [];
  const start = Date.now();
  const query = vi.fn(async () => {
    callTimes.push(Date.now() - start);
    return {
      models: [{ providerId: "fixture", modelId: "m1", available: true }],
      features: { conversation: true },
    };
  });
  const client = {
    snapshot: () => ({ connection: "ready", identity: { connectionId: "c1" } }),
    query,
  } as unknown as HostClient;
  const catalogs = new Map();
  let revision = "r0";
  let auxRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  // 模拟 host-services.ts scheduleAuxRefresh 的 setTimeout(..., 0) 异步派发。
  const schedulePublish = () => {
    if (auxRefreshTimer !== undefined) return;
    auxRefreshTimer = setTimeout(() => {
      auxRefreshTimer = undefined;
      refreshModelCatalogs(
        client,
        [
          {
            projectId: "demo",
            state: "ready",
            serviceGeneration: "gen-1",
            modelCatalogRevision: revision,
          },
        ],
        catalogs,
        schedulePublish,
        "prov-1",
        "demo",
      );
    }, 0);
  };

  // t=0 首次加载立即完成。
  schedulePublish();
  await vi.advanceTimersByTimeAsync(0);
  expect(callTimes).toEqual([0]);

  // 每 100ms 持续推进修订直到 t=3000ms（共 30 次壳层事件），模拟异步派发前新修订撞车；
  // maxWait 截止时间不得在真正派发前被重置，必须在约 1100ms、2200ms 处按上界派发而非拖到 3400ms。
  for (let step = 1; step <= 30; step += 1) {
    await vi.advanceTimersByTimeAsync(100);
    revision = `r${step}`;
    schedulePublish();
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(callTimes.length).toBeGreaterThanOrEqual(3);
  expect(callTimes[1]).toBeLessThanOrEqual(1150);
  expect(callTimes[2]).toBeLessThanOrEqual(2250);
});
