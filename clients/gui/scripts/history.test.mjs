import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const buildRequire = createRequire(new URL("../packages/client/package.json", import.meta.url));
const { outputFiles } = await buildRequire("esbuild").build({
  stdin: {
    contents: [
      `export { HostClient, applyConversationPatch } from ${JSON.stringify(fileURLToPath(new URL("../packages/client/src/index.ts", import.meta.url)))};`,
      `export { readObservationResult } from ${JSON.stringify(fileURLToPath(new URL("../packages/workbench/client/desktop-contract/conversation-history.ts", import.meta.url)))};`,
      `export { mergeHistory } from ${JSON.stringify(fileURLToPath(new URL("../packages/workbench/client/history-projection.ts", import.meta.url)))};`,
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const { HostClient, applyConversationPatch, readObservationResult, mergeHistory } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

const IDENTITY = {
  hostId: "host-1",
  hostGeneration: "host-gen-1",
  connectionId: "conn-1",
  gatewayGeneration: "gw-1",
  projectId: "project-1",
  serviceGeneration: "svc-1",
};

const user = (id, text) => ({ id, type: "userMessage", content: [{ type: "text", text }] });
const agent = (id, text, phase = "commentary") => ({ id, type: "agentMessage", text, phase });

async function openProjection(initialThread, { onOpen } = {}) {
  const threadId = initialThread.id;
  let baseline = structuredClone(initialThread);
  let openCount = 0;
  let subscriptionId = "session-1";
  let sequence = 0;
  let deliver = () => {
    throw new Error("Host projection transport not connected");
  };
  const client = new HostClient({
    origin: "areal-ui://app",
    bootstrap: async () => undefined,
    transport: async ({ onEvent }) => {
      deliver = onEvent;
      return {
        identity: {
          hostId: IDENTITY.hostId,
          hostGeneration: IDENTITY.hostGeneration,
          connectionId: IDENTITY.connectionId,
          gatewayGeneration: IDENTITY.gatewayGeneration,
        },
        transport: {
          close() {},
          async request(method) {
            if (method === "shell.subscribe") {
              return {
                connectionId: IDENTITY.connectionId,
                gatewayGeneration: IDENTITY.gatewayGeneration,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: IDENTITY.projectId,
                      workspace: "/workspace",
                      state: "ready",
                      projectless: false,
                      serviceGeneration: IDENTITY.serviceGeneration,
                      summaries: { state: "fresh", items: [] },
                      attention: { state: "fresh", count: 0 },
                    },
                  ],
                  navigation: [],
                },
              };
            }
            if (method === "session.open") {
              openCount += 1;
              subscriptionId = `session-${openCount}`;
              sequence = 0;
              const nextThread = onOpen ? onOpen(openCount, baseline) : baseline;
              return {
                connectionId: IDENTITY.connectionId,
                gatewayGeneration: IDENTITY.gatewayGeneration,
                subscriptionId,
                sequence: 0,
                projectId: IDENTITY.projectId,
                serviceGeneration: IDENTITY.serviceGeneration,
                threadId,
                view: "conversation",
                snapshot: { thread: structuredClone(nextThread) },
              };
            }
            return {};
          },
        },
      };
    },
  });
  await client.retry();
  await client.selectSession({ projectId: IDENTITY.projectId, threadId });

  const patch = (patchBody, overrides = {}) => {
    const nextSequence = overrides.sequence ?? ++sequence;
    deliver({
      connectionId: IDENTITY.connectionId,
      gatewayGeneration: IDENTITY.gatewayGeneration,
      subscriptionId: overrides.subscriptionId ?? subscriptionId,
      projectId: IDENTITY.projectId,
      serviceGeneration: overrides.serviceGeneration ?? IDENTITY.serviceGeneration,
      threadId,
      event: "session.updated",
      sequence: nextSequence,
      view: "conversation",
      patch: patchBody,
    });
  };
  const invalidate = (overrides = {}) => {
    const nextSequence = overrides.sequence ?? ++sequence;
    deliver({
      connectionId: IDENTITY.connectionId,
      gatewayGeneration: IDENTITY.gatewayGeneration,
      subscriptionId: overrides.subscriptionId ?? subscriptionId,
      projectId: IDENTITY.projectId,
      serviceGeneration: overrides.serviceGeneration ?? IDENTITY.serviceGeneration,
      threadId,
      event: "session.invalidated",
      sequence: nextSequence,
      view: "conversation",
    });
  };
  const waitForFreshOpen = async (expectedOpenCount) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const session = client.readsSnapshot().session;
      if (openCount >= expectedOpenCount && session.state === "fresh") return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Expected Host session reopen #${expectedOpenCount}`);
  };
  const sessionRead = () => client.readsSnapshot().session;
  const snapshot = () => {
    const session = sessionRead();
    assert.equal(session.state, "fresh");
    return session.value.snapshot;
  };
  const thread = () => readObservationResult(snapshot()).thread;
  return {
    client,
    patch,
    invalidate,
    waitForFreshOpen,
    sessionRead,
    snapshot,
    thread,
    setBaseline(next) {
      baseline = structuredClone(next);
    },
    openCount: () => openCount,
    close: () => client.close(),
  };
}

async function fixture(t) {
  const previous = {
    id: "previous",
    status: "completed",
    items: [user("old-user", "第一轮"), agent("old-agent", "第一轮回复", "final_answer")],
  };
  const items = [
    {
      ...user("user", "原始提问"),
      content: [...user("user", "原始提问").content, { type: "image", url: "areal-blob:fixture" }],
    },
    agent("early", "先检查已有实现"),
    { id: "tool", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
    user("steer", "补充要求"),
    agent("reply", "回复前缀"),
  ];
  const projection = await openProjection({
    id: "thread",
    turns: [previous, { id: "turn", status: "inProgress", items }],
  });
  t.after(() => projection.close());
  const turn = () => projection.thread().turns.at(-1);
  return { projection, previous, items, turn };
}

test("reasoning patches beyond 64 parts appear before completion and enforce schema bounds", async (t) => {
  const { projection, items, turn } = await fixture(t);
  const { notifications } = JSON.parse(
    readFileSync(new URL("../../../schemas/areal-core-v1.json", import.meta.url), "utf8"),
  );
  const summaryMax =
    notifications["item/reasoning/summaryTextDelta"].properties.summaryIndex.maximum;
  const contentMax = notifications["item/reasoning/textDelta"].properties.contentIndex.maximum;
  assert.equal(Number.isSafeInteger(summaryMax) && summaryMax > 64, true);
  assert.equal(Number.isSafeInteger(contentMax) && contentMax > 64, true);

  const sparseParts = (extra = []) => {
    const parts = Array.from({ length: 65 }, () => "");
    parts[63] = "63";
    parts[64] = "64";
    return [...parts, ...extra];
  };
  const reasoning = { type: "reasoning", id: "r", summary: [], content: [] };
  projection.patch({
    turns: [
      {
        id: "turn",
        order: [...items.map((item) => item.id), "r"],
        items: [{ id: "r", value: reasoning }],
      },
    ],
  });
  projection.patch({
    turns: [
      {
        id: "turn",
        items: [
          {
            id: "r",
            value: {
              ...reasoning,
              summary: sparseParts(),
              content: sparseParts(),
            },
          },
        ],
      },
    ],
  });
  for (const field of ["summary", "content"]) {
    const parts = turn().items.at(-1)[field];
    assert.equal(parts.length, 65);
    assert.deepEqual(parts.slice(63), ["63", "64"]);
  }
  // 畸形推理项与非法补丁由生产契约和 HostClient 拒绝，不得静默污染会话投影。
  assert.throws(
    () =>
      readObservationResult({
        thread: {
          id: "thread",
          turns: [
            {
              id: "turn",
              status: "inProgress",
              items: [{ id: "r", type: "reasoning", summary: "not-an-array", content: [] }],
            },
          ],
        },
      }),
    /历史响应结构无效/,
  );
  assert.throws(
    () =>
      applyConversationPatch(projection.snapshot(), {
        turns: [{ id: "turn", items: [{ id: "r", value: { id: "wrong-id", type: "reasoning" } }] }],
      }),
    /Invalid item patch/,
  );
});

test("tool replacements and removals survive late stale snapshots and out-of-order patches", async (t) => {
  const definition = (name) => ({ name, description: name, inputSchema: { type: "object" } });
  const source = { sourceTurnId: "first", configurationRevision: 1 };
  const original = {
    id: "thread",
    turns: [
      {
        id: "first",
        status: "completed",
        items: [{ id: "call", type: "dynamicToolCall", tool: "old" }],
      },
    ],
    dynamicTools: [definition("old")],
    desktop: { promptPrediction: { ...source, status: "ready", text: "Use the old tool" } },
  };
  const projection = await openProjection(original);
  t.after(() => projection.close());

  const next = [definition("new")];
  const unavailable = { ...source, status: "unavailable" };
  projection.patch({
    head: {
      thread: {
        id: original.id,
        toolsetRevision: 1,
        dynamicTools: next,
        desktop: { promptPrediction: unavailable },
      },
    },
    turns: [],
  });
  // 迟到/重放的旧序号或旧订阅快照不得回滚已替换的工具表或预测状态。
  const staleOriginalHead = {
    head: {
      thread: {
        id: original.id,
        toolsetRevision: 0,
        dynamicTools: original.dynamicTools,
        desktop: original.desktop,
      },
    },
    turns: [],
  };
  projection.patch(staleOriginalHead, { sequence: 1 });
  projection.patch(staleOriginalHead, { sequence: 2, subscriptionId: "session-stale" });
  projection.patch(staleOriginalHead, { sequence: 2, serviceGeneration: "svc-stale" });
  assert.deepEqual(projection.thread().dynamicTools, next);
  assert.deepEqual(projection.thread().desktop.promptPrediction, unavailable);

  projection.patch({
    head: {
      thread: {
        id: original.id,
        toolsetRevision: 2,
        dynamicTools: [],
        desktop: { promptPrediction: unavailable },
      },
    },
    turns: [],
  });
  projection.patch(
    {
      head: {
        thread: {
          id: original.id,
          toolsetRevision: 1,
          dynamicTools: next,
        },
      },
      turns: [],
    },
    { sequence: 1 },
  );
  projection.patch(staleOriginalHead, { sequence: 2 });
  assert.equal(projection.thread().toolsetRevision, 2);
  assert.deepEqual(projection.thread().dynamicTools, []);
  assert.deepEqual(projection.thread().turns, original.turns);
});

test("a budgeted display snapshot never turns a deferred toolset into an empty or older list", async (t) => {
  const id = "thread";
  const deferred = { id, toolsetRevision: 2, deferredDynamicToolCount: 1 };
  const tools = [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }];
  const projection = await openProjection({
    id,
    toolsetRevision: 1,
    dynamicTools: [{ name: "retired" }],
    turns: [],
  });
  t.after(() => projection.close());

  projection.patch({ head: { thread: deferred }, turns: [] });
  assert.equal(projection.thread().dynamicTools, undefined);
  assert.equal(projection.thread().deferredDynamicToolCount, 1);
  // 生产契约禁止同时携带 deferredDynamicToolCount 与空/实体 dynamicTools。
  assert.throws(
    () =>
      readObservationResult({
        thread: {
          id,
          toolsetRevision: 2,
          deferredDynamicToolCount: 1,
          dynamicTools: [],
          turns: [],
        },
      }),
    /历史响应结构无效/,
  );

  projection.patch({
    head: { thread: { id, toolsetRevision: 2, dynamicTools: tools } },
    turns: [],
  });
  projection.patch({ head: { thread: deferred }, turns: [] }, { sequence: 1 });
  assert.deepEqual(projection.thread().dynamicTools, tools);
  assert.equal(projection.thread().deferredDynamicToolCount, undefined);

  projection.patch({
    head: { thread: { id, toolsetRevision: 3, dynamicTools: [] } },
    turns: [],
  });
  projection.patch({ head: { thread: deferred }, turns: [] }, { sequence: 1 });
  assert.equal(projection.thread().toolsetRevision, 3);
  assert.deepEqual(projection.thread().dynamicTools, []);
  assert.equal(projection.thread().deferredDynamicToolCount, undefined);
});

for (const status of ["completed", "interrupted", "failed"]) {
  test(`compacted ${status} turn preserves user, steer, attachments and earlier agent messages`, async (t) => {
    const { projection, previous, items, turn } = await fixture(t);
    projection.patch({
      head: { thread: { id: "thread", contextCheckpoint: { compactions: 1 } } },
      turns: [],
    });
    const reply = agent("reply", "回复前缀与完整结尾", "final_answer");
    const media = {
      id: "media",
      type: "agentMedia",
      modality: "image",
      media: { uri: "areal-blob:generated" },
    };
    const terminalError = status === "failed" ? { message: "fixture failure" } : null;
    const terminalPatch = {
      turns: [
        {
          id: "turn",
          head: { id: "turn", status, durationMs: 3210, error: terminalError },
          order: [...items.map((item) => item.id), "media"],
          items: [
            { id: "reply", value: reply },
            { id: "media", value: media },
          ],
        },
      ],
    };
    projection.patch(terminalPatch);
    const expectedItems = [...items.slice(0, -1), reply, media];
    assert.deepEqual(turn().items, expectedItems);
    assert.equal(turn().status, status);
    assert.equal(turn().durationMs, 3210);
    assert.deepEqual(turn().error, terminalError);
    assert.deepEqual(projection.thread().turns[0], previous);
    // 重复终态不重复消息，迟到开始事件不回退终态。
    projection.patch(terminalPatch, { sequence: 2 });
    assert.deepEqual(turn().items, expectedItems, "重复终态不重复消息");
    projection.patch(
      {
        turns: [
          {
            id: "turn",
            head: { id: "turn", status: "inProgress" },
            order: [items[0].id],
            items: [{ id: items[0].id, value: items[0] }],
          },
        ],
      },
      { sequence: 1 },
    );
    assert.equal(turn().status, status, "迟到的开始回执不能回退终态");
    assert.deepEqual(turn().items, expectedItems);
    // 压缩后的热尾部快照与滚出历史页合并后仍保留完整用户输入、附件、工具与回复顺序。
    const compactedBaseline = {
      id: "thread",
      turns: [
        previous,
        { id: "turn", status, durationMs: 3210, error: terminalError, items: [reply, media] },
      ],
    };
    const rolledEntries = items.slice(0, -1).map((item) => ({
      sourceThreadId: "thread",
      sourceTurnId: "turn",
      sourceItemId: item.id,
      sourceTurnStatus: status,
      turn: { id: "turn", status, durationMs: 3210, error: terminalError },
      item,
    }));
    const merged = mergeHistory(compactedBaseline, rolledEntries);
    assert.deepEqual(merged.turns[0], previous);
    assert.deepEqual(merged.turns[1].items, expectedItems);
  });
}

test("empty terminal suffix and repeated start preserve streamed messages", async (t) => {
  const { projection, turn, items } = await fixture(t);
  projection.patch(
    {
      turns: [
        {
          id: "turn",
          head: { id: "turn", status: "inProgress" },
          order: [items[0].id, "reply"],
          items: [
            { id: items[0].id, value: items[0] },
            { id: "reply", value: agent("reply", "") },
          ],
        },
      ],
    },
    { sequence: 0 },
  );
  assert.deepEqual(turn().items, items);
  projection.patch({
    turns: [{ id: "turn", head: { id: "turn", status: "interrupted" }, items: [] }],
  });
  assert.equal(turn().status, "interrupted");
  assert.deepEqual(turn().items, items);
});

test("discarded model response stays removed across compaction and terminal updates", async (t) => {
  const { projection, turn, items } = await fixture(t);
  const keptIds = items.slice(0, -1).map((item) => item.id);
  const replacement = agent("replacement", "重试后的完整回复", "final_answer");
  projection.patch({
    turns: [{ id: "turn", order: keptIds, items: [] }],
  });
  projection.patch({
    turns: [
      {
        id: "turn",
        order: [...keptIds, "replacement"],
        items: [{ id: "replacement", value: agent("replacement", "") }],
      },
    ],
  });
  projection.patch({
    turns: [{ id: "turn", items: [{ id: "replacement", textAppend: replacement.text }] }],
  });
  projection.patch({
    turns: [
      {
        id: "turn",
        head: { id: "turn", status: "completed" },
        items: [{ id: "replacement", value: replacement }],
      },
    ],
  });
  const expected = [...items.slice(0, -1), replacement];
  assert.deepEqual(turn().items, expected);

  const snapshot = structuredClone(projection.thread());
  const recovered = await openProjection(snapshot);
  t.after(() => recovered.close());
  assert.deepEqual(recovered.thread().turns.at(-1).items, expected);

  // 完整重新观察是权威基线，不能把已丢弃或本地缓存的旧流式文本重新拼回。
  projection.setBaseline({
    ...snapshot,
    turns: [snapshot.turns[0], { ...turn(), items: [items[0], replacement] }],
  });
  projection.invalidate();
  await projection.waitForFreshOpen(2);
  assert.deepEqual(turn().items, [items[0], replacement]);
});
