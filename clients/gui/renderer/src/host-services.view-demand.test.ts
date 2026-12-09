import { describe, expect, it } from "vite-plus/test";
import type { HostClientOptions, ShellProject, SourceNavigation } from "@areal/client";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import type { PlatformServices, Snapshot } from "./services.js";

const connection = {
  hostId: "host",
  hostGeneration: "host-gen",
  connectionId: "connection",
  gatewayGeneration: "gateway-gen",
};

const project = {
  projectId: "canonical",
  alias: { sourceId: "source", projectId: "alias" },
  workspace: "/canonical",
  projectless: false,
  state: "ready",
  serviceGeneration: "core-gen",
  summaries: {
    state: "fresh",
    items: [{ id: "thread", name: "Host title", desktop: { archived: false } }],
  },
  attention: { state: "unknown" },
} satisfies ShellProject;

const navigation = {
  sourceId: "source",
  preferences: { sidebarSort: "manual" },
  settings: {},
  state: "available",
  bindings: [{ projectId: "canonical", alias: "alias", projectless: false }],
  projects: { alias: { title: "Host project title" } },
  threads: {},
  projectOrder: ["alias"],
  sections: [],
  sidebarThreadOrder: [],
  sidebarRevision: 1,
} satisfies SourceNavigation;

const identity = {
  connectionId: connection.connectionId,
  gatewayGeneration: connection.gatewayGeneration,
  subscriptionId: "session",
  projectId: "canonical",
  serviceGeneration: "core-gen",
  threadId: "thread",
  view: "conversation",
  sequence: 0,
};

const baseObservation = {
  thread: {
    id: "thread",
    name: "Host thread",
    turns: [
      {
        id: "latest-turn",
        status: "completed",
        items: [{ id: "latest-item", type: "agentMessage", text: "Latest reply" }],
      },
    ],
  },
  history: { snapshotId: "history-snap", complete: false, nextCursor: "page:1" },
};

function makePage(index: number, complete = false) {
  return {
    snapshotId: "history-snap",
    complete,
    nextCursor: complete ? null : `page:${index + 1}`,
    data: [
      {
        sourceThreadId: "thread",
        sourceTurnId: `turn-${index}`,
        sourceItemId: `item-${index}`,
        sourceTurnStatus: "completed",
        turn: { id: `turn-${index}`, status: "completed" },
        item: { id: `item-${index}`, type: "agentMessage", text: `Page ${index} body` },
      },
    ],
  };
}

function untilReady(services: PlatformServices) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Projection deadline"));
    }, 2000);
    const accept = (snapshot: Snapshot) => {
      if (snapshot.connection?.state === "ready") {
        clearTimeout(timer);
        stop();
        resolve();
      }
    };
    const stop = services.onState(accept);
    void services.snapshot().then(accept);
  });
}

function createControllableHost(
  pageHandler: (params: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const historyRequests: Array<Record<string, unknown>> = [];
  const factory: NonNullable<HostClientOptions["transport"]> = async () => ({
    identity: connection,
    transport: {
      close() {},
      async request(method, params, context) {
        if (method === "shell.subscribe")
          return {
            ...identity,
            subscriptionId: "shell",
            snapshot: { projects: [project], navigation: [navigation] },
          };
        if (method === "session.open")
          return { ...identity, ...context, threadId: params.threadId, snapshot: baseObservation };
        if (method === "session.history") {
          historyRequests.push(params);
          return { ...identity, sequence: 0, page: await pageHandler(params) };
        }
        return { closed: true };
      },
    },
  });
  const services = createHostReadServices(undefined, {
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw new Error("Unused bootstrap");
    },
    transport: factory,
  });
  return { services, historyRequests };
}

describe("view-scoped olderRead demand and commit-time cancellation", () => {
  it("skips obsolete commit cleanly without failure when sole consumer presses End", async () => {
    let releasePage!: () => void;
    const { services, historyRequests } = createControllableHost(async () => {
      await new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      return makePage(1);
    });
    try {
      await untilReady(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const before = (await services.snapshot()).projects[0].state.threads.thread;
      const gen = before.displayHistory.viewGeneration;

      await reads.acquire("view-a", gen);
      await reads.retain("view-a", 1, { turnId: "latest-turn", itemId: "latest-item" }, gen, 0);

      // View A 发起分页，在途时按下 End 推进 viewIntentEpoch 0 -> 1。
      const pending = reads.loadOlder(undefined, gen, {
        viewId: "view-a",
        viewIntentEpoch: 0,
        reason: "user",
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(historyRequests).toHaveLength(1);

      await reads.retain("view-a", 2, null, gen, 1);
      releasePage();

      // 必须静默成功返回（不抛错、不触发失败提示），且 pages/cursor 保持原状。
      await expect(pending).resolves.toBeUndefined();
      const after = (await services.snapshot()).projects[0].state.threads.thread;
      expect(after.turns.map((t: { id: string }) => t.id)).toEqual(["latest-turn"]);
      expect(after.displayHistory.pageTopology).toEqual(before.displayHistory.pageTopology);
      expect(after.displayHistory.loadingOlder).toBe(false);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("does not treat a second merely mounted view as a consumer of view A's olderRead", async () => {
    let releasePage!: () => void;
    const { services } = createControllableHost(async () => {
      await new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      return makePage(1);
    });
    try {
      await untilReady(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const gen = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
        .viewGeneration;

      // View B 仅挂载并停留在另一页，未加入本次 olderRead。
      await reads.acquire("view-a", gen);
      await reads.acquire("view-b", gen);
      await reads.retain("view-b", 1, { turnId: "latest-turn", itemId: "latest-item" }, gen, 0);

      const pending = reads.loadOlder(undefined, gen, {
        viewId: "view-a",
        viewIntentEpoch: 0,
        reason: "user",
      });
      await Promise.resolve();
      await Promise.resolve();

      // View A 按下 End -> 唯一消费者失效，即使 View B 挂载中也不应提交。
      await reads.retain("view-a", 2, null, gen, 1);
      releasePage();
      await expect(pending).resolves.toBeUndefined();

      const after = (await services.snapshot()).projects[0].state.threads.thread;
      expect(after.turns.map((t: { id: string }) => t.id)).toEqual(["latest-turn"]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("coalesces two joined views into one fetch and commits for view B after view A presses End", async () => {
    let releasePage!: () => void;
    const { services, historyRequests } = createControllableHost(async () => {
      await new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      return makePage(1);
    });
    try {
      await untilReady(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const gen = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
        .viewGeneration;

      await reads.acquire("view-a", gen);
      await reads.acquire("view-b", gen);

      const readA = reads.loadOlder(undefined, gen, {
        viewId: "view-a",
        viewIntentEpoch: 0,
        reason: "user",
      });
      const readB = reads.loadOlder(undefined, gen, {
        viewId: "view-b",
        viewIntentEpoch: 0,
        reason: "user",
      });
      await Promise.resolve();
      await Promise.resolve();
      // 两个加入同一请求的视图共享单次拉取。
      expect(historyRequests).toHaveLength(1);

      // View A 按 End 推进 epoch=1；View B 保持 epoch=0。
      await reads.retain("view-a", 2, null, gen, 1);
      releasePage();
      await Promise.all([readA, readB]);

      // 单次提交，View B 获得新页。
      const after = (await services.snapshot()).projects[0].state.threads.thread;
      expect(after.turns.map((t: { id: string }) => t.id)).toEqual(["turn-1", "latest-turn"]);
      expect(historyRequests).toHaveLength(1);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("allows commit when consumer browses across item boundaries (revision changes, epoch unchanged)", async () => {
    let releasePage!: () => void;
    const { services } = createControllableHost(async () => {
      await new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      return makePage(1);
    });
    try {
      await untilReady(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const gen = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
        .viewGeneration;

      await reads.acquire("view-a", gen);
      const pending = reads.loadOlder(undefined, gen, {
        viewId: "view-a",
        viewIntentEpoch: 0,
        reason: "user",
      });
      await Promise.resolve();
      await Promise.resolve();

      // 普通跨项浏览：revision 从 1 -> 2，但 viewIntentEpoch 保持 0。
      await reads.retain("view-a", 2, { turnId: "latest-turn", itemId: "latest-item" }, gen, 0);
      releasePage();
      await expect(pending).resolves.toBeUndefined();

      const after = (await services.snapshot()).projects[0].state.threads.thread;
      expect(after.turns.map((t: { id: string }) => t.id)).toEqual(["turn-1", "latest-turn"]);
    } finally {
      disposeHostReadServices(services);
    }
  });

  it("keeps pages + stalePages bounded at <= 16 under view-scoped loading", async () => {
    const { services } = createControllableHost((params) => {
      const n = Number(String(params.cursor).split(":")[1]);
      return makePage(n, n >= 24);
    });
    try {
      await untilReady(services);
      const reads = services.reads!;
      await reads.selectSession({ projectId: "alias", threadId: "thread" });
      const gen = (await services.snapshot()).projects[0].state.threads.thread.displayHistory
        .viewGeneration;
      await reads.acquire("view-a", gen);
      for (let i = 1; i <= 22; i++) {
        await reads.loadOlder(undefined, gen, {
          viewId: "view-a",
          viewIntentEpoch: 0,
          reason: "user",
        });
      }
      const after = (await services.snapshot()).projects[0].state.threads.thread;
      // 16 常驻页 + 1 个实时尾轮 = 至多 17 个 turn，常驻分页数严格 <= 16。
      expect(after.turns.length).toBeLessThanOrEqual(17);
      const loadedPages = after.displayHistory.pageTopology.filter(
        (p: { loaded?: boolean }) => p.loaded,
      );
      expect(loadedPages.length).toBeLessThanOrEqual(16);
    } finally {
      disposeHostReadServices(services);
    }
  });
});
