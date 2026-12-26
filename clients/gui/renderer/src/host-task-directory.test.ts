import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HostClient, ShellProject } from "@areal/client";
import { refreshTaskDirectory, type TaskDirectoryState } from "./host-task-directory.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("task directory refresh", () => {
  it("refreshes the logical project when its execution worktree changes", async () => {
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    const refreshed: unknown[] = [];
    window.addEventListener("areal-scheduled-tasks-changed", (event) => {
      refreshed.push((event as CustomEvent).detail);
    });
    const client = {
      workbench: async () => ({
        data: [{ id: "task", projectId: "logical-alias", executionProjectId: "execution-alias" }],
      }),
    } as unknown as HostClient;
    const state: TaskDirectoryState = { tasks: new Map(), reads: new Map([["execution", "c:1"]]) };
    const projects = [
      { projectId: "execution", logicalProjectId: "logical", state: "ready", taskRevision: "c:2" },
    ] as unknown as ShellProject[];
    const ids = new Map([
      ["execution", "execution-alias"],
      ["logical", "logical-alias"],
    ]);
    refreshTaskDirectory(client, projects, ids, state, () => {});
    await vi.waitFor(() => expect(refreshed).toEqual(["logical-alias"]));
    expect(state.tasks.get("execution")).toMatchObject({
      task: { id: "task", projectId: "logical-alias", executionProjectId: "execution-alias" },
    });
  });

  it("backs off after a failed read instead of re-reading on every publish", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let fail = true;
    const client = {
      workbench: async () => {
        calls++;
        if (fail) throw new Error("backend unavailable");
        return { data: [{ id: "task", projectId: "alias" }] };
      },
    } as unknown as HostClient;
    const projects = [
      { projectId: "host", state: "ready", taskRevision: "c:1" },
    ] as unknown as ShellProject[];
    const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
    const refresh = () =>
      refreshTaskDirectory(client, projects, new Map([["host", "alias"]]), state, refresh);
    refresh();
    await vi.advanceTimersByTimeAsync(0);
    // 失败后的重绘不再触发读取。
    refresh();
    refresh();
    expect(calls).toBe(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(2);
    expect(state.tasks.get("host")).toMatchObject({ task: { id: "task" } });
  });
});

it("retains the last directory across disconnect and evicts removed projects", () => {
  const tasks = new Map([["p", { a: { id: "a" } }]]);
  const state = { tasks, reads: new Map([["p", "r"]]) };
  const refresh = (projects: ShellProject[]) =>
    refreshTaskDirectory({} as HostClient, projects, new Map(), state, vi.fn());
  refresh([{ projectId: "p", state: "stopped" } as ShellProject]);
  expect(tasks.get("p")).toEqual({ a: { id: "a" } });
  refresh([]);
  expect(tasks.size).toBe(0);
});

it("keeps published rows in a cold failed project when individual reads are unavailable", async () => {
  const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const workbench = vi.fn(async () => ({
    data: [{ id: "daily", projectId: "offline", mode: "scheduled" }],
    owners: [
      {
        projectId: "offline",
        status: "unobserved",
        source: "published",
        coverage: { kind: "snapshot" },
      },
    ],
    errors: [],
    hasMore: false,
  }));
  const projects = [{ projectId: "canonical", state: "failed" }] as ShellProject[];
  const refresh = () =>
    refreshTaskDirectory(
      { workbench } as unknown as HostClient,
      projects,
      new Map([["canonical", "offline"]]),
      state,
      refresh,
    );
  refresh();
  await vi.waitFor(() =>
    expect(state.tasks.get("canonical")?.daily).toMatchObject({ id: "daily" }),
  );
  expect(workbench).toHaveBeenCalledExactlyOnceWith("tasks.read", {
    operation: "observe",
    limit: 1024,
  });
});

it("rereads a sleeping import when the navigation binding changes during a cold read", async () => {
  const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const ids = new Map([["canonical", "old"]]);
  const projects = [{ projectId: "canonical", state: "failed" }] as ShellProject[];
  let finish!: () => void;
  const workbench = vi.fn(async () => {
    const alias = ids.get("canonical");
    if (alias === "old") await new Promise<void>((resolve) => (finish = resolve));
    return {
      data: [{ projectId: alias, id: "daily", mode: "scheduled", paused: true }],
      errors: [],
    };
  });
  const refresh = () =>
    refreshTaskDirectory({ workbench } as unknown as HostClient, projects, ids, state, refresh);
  refresh();
  ids.set("canonical", "imported");
  refresh();
  finish();
  await vi.waitFor(() =>
    expect(state.tasks.get("canonical")?.daily).toMatchObject({ projectId: "imported" }),
  );
  expect(workbench).toHaveBeenCalledTimes(2);
});

it("coalesces multiple taskRevision updates while a tasks.read is in flight into a single follow-up", async () => {
  const replies: Array<(value: unknown) => void> = [];
  const workbench = vi.fn(
    () =>
      new Promise((resolve) => {
        replies.push(resolve);
      }),
  );
  const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const ids = new Map([["p1", "p1"]]);
  let revision = "c:1";
  const refresh = () =>
    refreshTaskDirectory(
      { workbench } as unknown as HostClient,
      [{ projectId: "p1", state: "ready", taskRevision: revision } as ShellProject],
      ids,
      state,
      refresh,
    );

  refresh();
  expect(workbench).toHaveBeenCalledTimes(1);

  // 首个 tasks.read 尚未返回时连续推进 3 次修订，必须单飞合并，不能并发堆叠请求。
  revision = "c:2";
  refresh();
  revision = "c:3";
  refresh();
  revision = "c:4";
  refresh();
  expect(workbench).toHaveBeenCalledTimes(1);

  // 首个请求完成后仅触发 1 次补读以拿到最新修订。
  replies[0]({ data: [{ id: "t1", projectId: "p1" }], errors: [] });
  await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(2));
  replies[1]({ data: [{ id: "t2", projectId: "p1" }], errors: [] });
  await vi.waitFor(() => expect(state.tasks.get("p1")?.t2).toMatchObject({ id: "t2" }));
  expect(workbench).toHaveBeenCalledTimes(2);
});

it("prunes obsolete old-alias tasks after a cold alias rebind and a disjoint follow-up", async () => {
  const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const ids = new Map([["canonical", "old"]]);
  const projects = [{ projectId: "canonical", state: "failed" }] as ShellProject[];
  const replies: Array<(value: unknown) => void> = [];
  const workbench = vi.fn(
    () =>
      new Promise((resolve) => {
        replies.push(resolve);
      }),
  );
  const refresh = () =>
    refreshTaskDirectory({ workbench } as unknown as HostClient, projects, ids, state, refresh);

  // 场景 1：冷读在途期间别名改绑（old -> imported），后续补读返回不相交的新任务，不得残留旧任务。
  refresh();
  expect(workbench).toHaveBeenCalledTimes(1);
  ids.set("canonical", "imported");
  refresh();
  replies[0]({
    data: [{ id: "obsolete-task", projectId: "old", mode: "scheduled" }],
    errors: [],
    hasMore: false,
  });
  await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(2));
  replies[1]({
    data: [{ id: "fresh-task", projectId: "imported", mode: "scheduled" }],
    errors: [],
    hasMore: false,
  });
  await vi.waitFor(() =>
    expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["fresh-task"]),
  );
  expect(state.tasks.get("canonical")?.["obsolete-task"]).toBeUndefined();

  // 场景 2：已完成冷读后再次改绑别名（imported -> rebound-2），成功补读返回不相交任务也必须替换旧任务。
  ids.set("canonical", "rebound-2");
  refresh();
  await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(3));
  replies[2]({
    data: [{ id: "newest-task", projectId: "rebound-2", mode: "scheduled" }],
    errors: [],
    hasMore: false,
  });
  await vi.waitFor(() =>
    expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["newest-task"]),
  );
  expect(state.tasks.get("canonical")?.["fresh-task"]).toBeUndefined();
});

it("keeps superseded cold reads dirty across A->B->A and committed-A then pending B->C->B flaps", async () => {
  const projects = [{ projectId: "canonical", state: "failed" }] as ShellProject[];

  // 场景 1：冷启动 A -> B -> A 改绑抖动，首读响应被丢弃后仍须触发补读并落定 A 的任务。
  {
    const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
    const ids = new Map([["canonical", "alias-a"]]);
    const replies: Array<(value: unknown) => void> = [];
    const workbench = vi.fn(
      () =>
        new Promise((resolve) => {
          replies.push(resolve);
        }),
    );
    const refresh = () =>
      refreshTaskDirectory({ workbench } as unknown as HostClient, projects, ids, state, refresh);

    refresh();
    expect(workbench).toHaveBeenCalledTimes(1);
    ids.set("canonical", "alias-b");
    refresh();
    ids.set("canonical", "alias-a");
    refresh();
    replies[0]({
      data: [{ id: "task-a", projectId: "alias-a", mode: "scheduled" }],
      errors: [],
      hasMore: false,
    });
    await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(2));
    replies[1]({
      data: [{ id: "task-a", projectId: "alias-a", mode: "scheduled" }],
      errors: [],
      hasMore: false,
    });
    await vi.waitFor(() =>
      expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["task-a"]),
    );
  }

  // 场景 2：已提交 A 后改绑到 B，在途又抖动 B -> C -> B；补读完成后必须替换掉旧别名 A 的任务。
  {
    const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
    const ids = new Map([["canonical", "alias-a"]]);
    const replies: Array<(value: unknown) => void> = [];
    const workbench = vi.fn(
      () =>
        new Promise((resolve) => {
          replies.push(resolve);
        }),
    );
    const refresh = () =>
      refreshTaskDirectory({ workbench } as unknown as HostClient, projects, ids, state, refresh);

    refresh();
    replies[0]({
      data: [{ id: "task-a", projectId: "alias-a", mode: "scheduled" }],
      errors: [],
      hasMore: false,
    });
    await vi.waitFor(() =>
      expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["task-a"]),
    );

    ids.set("canonical", "alias-b");
    refresh();
    expect(workbench).toHaveBeenCalledTimes(2);
    ids.set("canonical", "alias-c");
    refresh();
    ids.set("canonical", "alias-b");
    refresh();

    replies[1]({
      data: [{ id: "task-b-superseded", projectId: "alias-b", mode: "scheduled" }],
      errors: [],
      hasMore: false,
    });
    await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(3));
    replies[2]({
      data: [{ id: "task-b-final", projectId: "alias-b", mode: "scheduled" }],
      errors: [],
      hasMore: false,
    });
    await vi.waitFor(() =>
      expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["task-b-final"]),
    );
    expect(state.tasks.get("canonical")?.["task-a"]).toBeUndefined();
  }
});

it("retains rebind provenance across truncated merges until a complete replacement commits", async () => {
  const state: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const ids = new Map([
    ["canonical", "alias-a"],
    ["other", "other"],
  ]);
  let otherRevision = "c:1";
  const replies: Array<(value: unknown) => void> = [];
  const workbench = vi.fn(
    () =>
      new Promise((resolve) => {
        replies.push(resolve);
      }),
  );
  const refresh = () =>
    refreshTaskDirectory(
      { workbench } as unknown as HostClient,
      [
        { projectId: "canonical", state: "failed" } as ShellProject,
        { projectId: "other", state: "ready", taskRevision: otherRevision } as ShellProject,
      ],
      ids,
      state,
      refresh,
    );

  // 先提交 A 的目录快照。
  refresh();
  replies[0]({
    data: [{ id: "task-a", projectId: "alias-a", mode: "scheduled" }],
    errors: [],
    hasMore: false,
  });
  await vi.waitFor(() =>
    expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["task-a"]),
  );

  // 改绑到 B 后首次补读被截断（hasMore: true）：可先合并 B 的部分行，但不得将 B 记为已完整替换。
  ids.set("canonical", "alias-b");
  refresh();
  await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(2));
  replies[1]({
    data: [{ id: "task-b-partial", projectId: "alias-b", mode: "scheduled" }],
    errors: [],
    hasMore: true,
  });
  await vi.waitFor(() =>
    expect(Object.keys(state.tasks.get("canonical") ?? {}).sort()).toEqual([
      "task-a",
      "task-b-partial",
    ]),
  );

  // 后续一次无截断的完整读取（仍绑定 B）必须完整替换目录并清掉残留的 task-a。
  otherRevision = "c:2";
  refresh();
  await vi.waitFor(() => expect(workbench).toHaveBeenCalledTimes(3));
  replies[2]({
    data: [{ id: "task-b-complete", projectId: "alias-b", mode: "scheduled" }],
    errors: [],
    hasMore: false,
  });
  await vi.waitFor(() =>
    expect(Object.keys(state.tasks.get("canonical") ?? {})).toEqual(["task-b-complete"]),
  );
  expect(state.tasks.get("canonical")?.["task-a"]).toBeUndefined();
});
