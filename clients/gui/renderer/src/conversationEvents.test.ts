import { expect, test } from "vite-plus/test";
import { HostClient, type JsonObject } from "@areal/client";
import { mergeHistory } from "@areal/workbench/history-projection";
import { readObservationResult } from "./host-services.js";
import { retryProgress, runningCompaction, turnTimelineNotices } from "./conversationEvents.js";
import { executionSegments } from "./conversationPresentation.js";

const HOST_IDENTITY = {
  hostId: "host-1",
  hostGeneration: "host-gen-1",
  connectionId: "conn-1",
  gatewayGeneration: "gw-1",
  projectId: "project-1",
  serviceGeneration: "svc-1",
  subscriptionId: "session-1",
};

async function openHostConversation(thread: JsonObject) {
  const threadId = String(thread.id);
  let deliver: (event: unknown) => void = () => {
    throw new Error("Host projection transport not connected");
  };
  let sequence = 0;
  const client = new HostClient({
    origin: "areal-ui://app",
    bootstrap: async () => undefined,
    transport: async ({ onEvent }) => {
      deliver = onEvent;
      return {
        identity: {
          hostId: HOST_IDENTITY.hostId,
          hostGeneration: HOST_IDENTITY.hostGeneration,
          connectionId: HOST_IDENTITY.connectionId,
          gatewayGeneration: HOST_IDENTITY.gatewayGeneration,
        },
        transport: {
          close() {},
          async request(method) {
            if (method === "shell.subscribe") {
              return {
                connectionId: HOST_IDENTITY.connectionId,
                gatewayGeneration: HOST_IDENTITY.gatewayGeneration,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: HOST_IDENTITY.projectId,
                      workspace: "/workspace",
                      state: "ready",
                      projectless: false,
                      serviceGeneration: HOST_IDENTITY.serviceGeneration,
                      summaries: { state: "fresh", items: [] },
                      attention: { state: "fresh", count: 0 },
                    },
                  ],
                  navigation: [],
                },
              };
            }
            if (method === "session.open") {
              return {
                connectionId: HOST_IDENTITY.connectionId,
                gatewayGeneration: HOST_IDENTITY.gatewayGeneration,
                subscriptionId: HOST_IDENTITY.subscriptionId,
                sequence: 0,
                projectId: HOST_IDENTITY.projectId,
                serviceGeneration: HOST_IDENTITY.serviceGeneration,
                threadId,
                view: "conversation",
                snapshot: { thread },
              };
            }
            return {};
          },
        },
      };
    },
  });
  await client.retry();
  await client.selectSession({ projectId: HOST_IDENTITY.projectId, threadId });
  return {
    client,
    patch(
      patch: JsonObject,
      overrides: Partial<{ sequence: number; subscriptionId: string }> = {},
    ) {
      const nextSequence = overrides.sequence ?? ++sequence;
      deliver({
        connectionId: HOST_IDENTITY.connectionId,
        gatewayGeneration: HOST_IDENTITY.gatewayGeneration,
        subscriptionId: overrides.subscriptionId ?? HOST_IDENTITY.subscriptionId,
        projectId: HOST_IDENTITY.projectId,
        serviceGeneration: HOST_IDENTITY.serviceGeneration,
        threadId,
        event: "session.updated",
        sequence: nextSequence,
        view: "conversation",
        patch,
      });
    },
    observedThread() {
      const session = client.readsSnapshot().session;
      expect(session.state).toBe("fresh");
      if (session.state !== "fresh") throw new Error("Expected fresh Host session");
      return readObservationResult(session.value.snapshot).thread;
    },
    close() {
      client.close();
    },
  };
}

const activity = (id: string, kind: string, status: string, more = {}) => ({
  id,
  logicalId: "request",
  kind,
  status,
  ...more,
});
test("retry states retain the logical request outcome across unrelated failures", () => {
  const failed = activity("first", "model", "failed");
  const waiting = activity("wait", "retryWait", "running", { retryDelayMs: 250 });
  expect(retryProgress({ status: "inProgress", trace: { activities: [failed, waiting] } })).toEqual(
    [{ id: "request", attempts: 1, state: "waiting", delayMs: 250 }],
  );
  const recovered = [
    failed,
    { ...waiting, status: "completed" },
    activity("next", "model", "completed"),
  ];
  expect(
    retryProgress({
      status: "failed",
      trace: {
        activities: [...recovered, activity("other", "model", "failed", { logicalId: "other" })],
      },
    })[0].state,
  ).toBe("recovered");
  const stopped = [
    failed,
    { ...waiting, status: "completed" },
    activity("next", "model", "failed"),
  ];
  expect(retryProgress({ status: "failed", trace: { activities: stopped } })[0].state).toBe(
    "stopped",
  );
  expect(
    retryProgress({
      status: "failed",
      trace: {
        activities: [...stopped.slice(0, -1), { ...stopped.at(-1), retryDisposition: "exhausted" }],
      },
    })[0].state,
  ).toBe("exhausted");
});
test("Host conversation projection preserves retry facts, message creation time and consecutive model changes", async () => {
  const projection = await openHostConversation({
    id: "thread",
    desktop: { configuration: { revision: 1 } },
    turns: [
      {
        id: "turn",
        status: "inProgress",
        items: [{ id: "message", type: "agentMessage", text: "", createdAt: 123 }],
      },
    ],
  });
  try {
    const changes = [
      {
        revision: 2,
        occurredAt: 123,
        from: { providerId: null, modelId: "a" },
        to: { providerId: "p", modelId: "b" },
      },
      {
        revision: 3,
        occurredAt: 124,
        from: { providerId: "p", modelId: "b" },
        to: { providerId: "p", modelId: "c" },
      },
    ];
    projection.patch({
      head: {
        thread: {
          id: "thread",
          desktop: { configuration: { revision: 3 }, modelChanges: changes },
        },
      },
      turns: [],
    });
    // 迟到/重放的旧序号事件不得覆盖较新的配置与模型切换记录。
    projection.patch(
      {
        head: {
          thread: {
            id: "thread",
            desktop: { configuration: { revision: 2 }, modelChanges: changes.slice(0, 1) },
          },
        },
        turns: [],
      },
      { sequence: 1 },
    );
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            trace: { activities: [activity("first", "model", "running")] },
          },
          items: [],
        },
      ],
    });
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            trace: { activities: [activity("first", "model", "failed")] },
          },
          items: [],
        },
      ],
    });
    projection.patch({
      turns: [{ id: "turn", items: [{ id: "message", textAppend: "answer" }] }],
    });
    const thread = projection.observedThread();
    expect(thread.desktop?.configuration).toEqual({ revision: 3 });
    expect(thread.desktop?.modelChanges).toEqual(changes);
    expect(thread.turns[0].items[0].createdAt).toBe(123);
    expect(thread.turns[0].items[0].text).toBe("answer");
    expect(thread.turns[0].trace).toEqual({ activities: [activity("first", "model", "failed")] });
  } finally {
    projection.close();
  }
});

test("an inner HTTP retry budget does not announce terminal exhaustion while Core continues", () => {
  expect(
    retryProgress({
      status: "inProgress",
      trace: {
        activities: [activity("last-http", "model", "failed", { retryDisposition: "exhausted" })],
      },
    })[0].state,
  ).toBe("retrying");
});

test("retryProgress preserves the latest non-empty trace error on stopped retries", () => {
  const entries = retryProgress({
    status: "interrupted",
    trace: {
      activities: [
        activity("m1", "model", "failed", { error: "first timeout" }),
        activity("w1", "retryWait", "completed", { retryDelayMs: 1000 }),
        activity("m2", "model", "failed", { error: "upstream 504" }),
      ],
    },
  });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    state: "stopped",
    attempts: 2,
    error: "upstream 504",
  });
});

test("Host conversation projection clears transient modelRetry once a new model request begins running", async () => {
  const projection = await openHostConversation({
    id: "thread",
    turns: [{ id: "turn", status: "inProgress", items: [] }],
  });
  try {
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            modelRetry: { purpose: "solve", retry: 2, delayMs: 250 },
          },
          items: [],
        },
      ],
    });
    expect(projection.observedThread().turns[0].modelRetry).toEqual({
      purpose: "solve",
      retry: 2,
      delayMs: 250,
    });
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            trace: { activities: [activity("m2", "model", "running")] },
          },
          items: [],
        },
      ],
    });
    const turn = projection.observedThread().turns[0];
    expect(turn.modelRetry).toBeUndefined();
    expect(turn.trace).toEqual({ activities: [activity("m2", "model", "running")] });
  } finally {
    projection.close();
  }
});

test("Host conversation projection accepts live compaction traceActivity without logicalId", async () => {
  const projection = await openHostConversation({
    id: "thread",
    turns: [
      { id: "turn", status: "inProgress", items: [{ id: "tool-1", type: "dynamicToolCall" }] },
    ],
  });
  try {
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            trace: {
              activities: [
                {
                  id: "cmp-1",
                  kind: "compaction",
                  label: "上下文压缩",
                  afterItemId: "tool-1",
                  logicalId: null,
                  status: "running",
                },
              ],
            },
          },
          items: [],
        },
      ],
    });
    expect(runningCompaction(projection.observedThread().turns[0])).toBe(true);
    expect(turnTimelineNotices(projection.observedThread().turns[0])).toEqual([]);
    projection.patch({
      turns: [
        {
          id: "turn",
          head: {
            id: "turn",
            status: "inProgress",
            trace: {
              activities: [
                {
                  id: "cmp-1",
                  kind: "compaction",
                  label: "上下文压缩",
                  afterItemId: "tool-1",
                  logicalId: null,
                  status: "completed",
                },
              ],
            },
          },
          items: [],
        },
      ],
    });
    expect(runningCompaction(projection.observedThread().turns[0])).toBe(false);
    expect(turnTimelineNotices(projection.observedThread().turns[0])).toMatchObject([
      { id: "compaction:cmp-1", noticeKind: "compaction", afterItemId: "tool-1" },
    ]);
  } finally {
    projection.close();
  }
});

test("turnTimelineNotices preserves trace order and retry afterItemId", () => {
  const turn = {
    status: "completed",
    trace: {
      activities: [
        { id: "m1", logicalId: "req-1", kind: "model", status: "failed", afterItemId: "t1" },
        { id: "w1", logicalId: "req-1", kind: "retryWait", status: "completed", afterItemId: "t1" },
        { id: "m2", logicalId: "req-1", kind: "model", status: "completed", afterItemId: "t1" },
        { id: "cmp-1", kind: "compaction", status: "completed", afterItemId: "t1" },
      ],
    },
  };
  expect(retryProgress(turn)).toMatchObject([
    { id: "req-1", state: "recovered", afterItemId: "t1" },
  ]);
  expect(turnTimelineNotices(turn).map((notice) => [notice.id, notice.afterItemId])).toEqual([
    ["retry:req-1", "t1"],
    ["compaction:cmp-1", "t1"],
  ]);
});

test("mergeHistory adopts Core's remapped public afterItemId from older pages while preserving live activity status", () => {
  const baseline = {
    id: "thread",
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [{ id: "t2", type: "dynamicToolCall", tool: "run_command", status: "completed" }],
        trace: {
          activities: [
            { id: "c1", kind: "compaction", status: "completed", afterItemId: "mc-hidden" },
            { id: "c2", kind: "compaction", status: "running", afterItemId: "t2" },
          ],
        },
      },
    ],
  };
  const merged = mergeHistory(baseline as never, [
    {
      sourceTurnId: "turn-1",
      sourceItemId: "u1",
      sourceTurnStatus: "inProgress",
      turn: {
        id: "turn-1",
        status: "inProgress",
        trace: {
          activities: [
            { id: "c1", kind: "compaction", status: "completed", afterItemId: "u1" },
            { id: "c2", kind: "compaction", status: "completed", afterItemId: "t2" },
          ],
        },
      },
      item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
    } as never,
  ]);
  const turn = merged.turns?.[0];
  expect(turn?.trace?.activities).toEqual([
    { id: "c1", kind: "compaction", status: "completed", afterItemId: "u1" },
    { id: "c2", kind: "compaction", status: "running", afterItemId: "t2" },
  ]);
  const segments = executionSegments(
    turn?.items ?? [],
    turn?.status ?? "",
    turnTimelineNotices(turn!),
  );
  expect(segments.map((s) => s.id)).toEqual(["u1", "compaction:c1", "execution:t2"]);
});

test("Host conversation projection updates contextCheckpoint metadata on live compaction", async () => {
  const projection = await openHostConversation({ id: "fork-child", turns: [] });
  try {
    projection.patch({
      head: {
        thread: {
          id: "fork-child",
          contextCheckpoint: { compactions: 1, throughItemId: "parent-a1" },
        },
      },
      turns: [],
    });
    expect(projection.observedThread().contextCheckpoint).toEqual({
      compactions: 1,
      throughItemId: "parent-a1",
    });
  } finally {
    projection.close();
  }
});
