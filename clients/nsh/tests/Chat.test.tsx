import { readModelCatalog } from "../../client-ts/src/model-catalog/index.ts";
import historyVectors from "./client-history-contract-vectors.json";
import commitVectors from "./client-commit-contract-vectors.json";
import { commitBatch, type Projection } from "../features/chat/commits";

import { expect, open, test } from "nsh/test";
import { SessionProjection } from "../../client-ts/src/session/projection.ts";
import { sendReceipt } from "../../client-ts/src/session/receipts.ts";
import { createDeterministicTestAdapter, createOrdinaryHostWsAdapter } from "../transports/localHostTransport";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { formatBrowserElementChipLabel } from "../features/chat/ChatFeature";
import { uiLocale } from "../shared/i18n";
import { Rows } from "../features/chat/rows";
import { sessionActions } from "../features/chat/actions";
import type { ReadingSnapshot } from "../features/chat/types";

const snapshot = (texts: string[], generation = 1): ReadingSnapshot => ({
  threadId: "thread",
  freshness: "fresh",
  pendingUnknownCount: 0,
  canSend: true,
  generation,
  turns: texts.map((text, i) => ({
    id: String(i),
    status: "completed",
    items: [{ id: "a", type: "agentMessage", text }],
  })),
});

test("stream keeps other rows stable and replaces generation on re-open", () => {
  const first = new Rows(snapshot(["one", "中文🙂"]));
  first.at(1).document();
  const next = new Rows(snapshot(["one", "中文🙂\n```"]), first);
  expect(next.at(0) === first.at(0)).toBe(true);
  expect(JSON.stringify(next.spliceFrom(first))).toBe("[1,1,1]");
  expect(next.at(1).revision).toBe(2);
  const reset = new Rows(snapshot(["one", "中文🙂"], 2), next);
  expect(reset.at(0) === first.at(0)).toBe(false);
});

test("find navigates loaded UTF-16 hits across recycled rows", async () => {
  const app = await open("../verification/Demo.tsx", { platform: "macos" });
  await app.waitFor("Stage 0 Host history loaded");
  await app.press("Load 1,500 Turns");
  await app.press("Find");
  await app.type("id:chat.find", "Turn");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  await app.press("Prev");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  await app.press("Close find");
  expect(app.count("id:chat.match")).toBe(0);
});

test("ledger failure prevents dispatch and delayed persistence cannot clear new text", async () => {
  const adapter = createDeterministicTestAdapter();
  let failed = true,
    writes = 0,
    cleared = false;
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t", undefined, {
    loadLedger: () => null,
    loadDraft: () => null,
    saveDraft: () => {},
    async saveLedger() {
      if (failed) throw Error("disk");
      if (++writes === 2) workflow.noteDraftEdited();
    },
  });
  await workflow.open(() => {});
  const send = () =>
    workflow.submit(
      crypto.randomUUID(),
      "draft",
      () => {
        cleared = true;
      },
      () => {},
    );
  await send().catch(() => {});
  expect(adapter.sendCount()).toBe(0);
  failed = false;
  await send();
  expect(adapter.sendCount()).toBe(1);
  expect(cleared).toBe(false);
  workflow.dispose();
});

test("queue acceptance remains distinct from turn admission", () => {
  const result = sendReceipt("p", "t", "request", {
    admissionState: "accepted",
    submissionUnknown: false,
    method: "session.send",
    commandId: "request",
    target: { threadId: "t" },
    receipt: { queueItemId: "queue" },
  });
  if (result.outcome !== "accepted") throw Error("Missing admission");
  expect(result.outcome).toBe("accepted");
  expect(result.queueItemId).toBe("queue");
});

test("history prepend validates cursor and preserves stable row identities", async () => {
  const adapter = createDeterministicTestAdapter();
  const original = adapter.openThread;
  adapter.openThread = async (p, t) => {
    const result = await original(p, t);
    result.snapshot.history = { view: "own", complete: false, nextCursor: "older" };
    return result;
  };
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>(method: string, params: Record<string, unknown>) => {
        expect(method).toBe("session.history");
        expect(params.cursor).toBe("older");
        return {
          ...owner,
          view: "conversation",
          page: {
            snapshotId: "s",
            complete: true,
            nextCursor: null,
            data: [
              {
                sourceThreadId: owner.threadId,
                sourceTurnId: "old",
                sourceItemId: "i",
                sourceTurnStatus: "completed",
                turn: { id: "old", status: "completed" },
                item: { id: "i", type: "agentMessage", text: "earlier" },
              },
            ],
          },
        } as T;
      },
      async () => {
        throw Error("write");
      },
    );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t");
  const initial = new Rows(await workflow.open(() => {}));
  await workflow.older(
    async () => {},
    () => {},
  );
  const updated = new Rows(workflow.readSnapshot(), initial);
  expect(updated.at(1) === initial.at(0)).toBe(true);
  expect(JSON.stringify(updated.spliceFrom(initial))).toBe("[0,0,1]");
  expect(workflow.readSnapshot().historyComplete).toBe(true);
  workflow.dispose();
});

test("cold history keeps a failure notice separate from identical pasted text", async () => {
  const adapter = createDeterministicTestAdapter();
  const original = adapter.openThread;
  adapter.openThread = async (p, t) => {
    const result = await original(p, t);
    result.snapshot.history = { view: "own", complete: false, nextCursor: "older" };
    return result;
  };
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>(method: string, params: Record<string, unknown>) => {
        expect(method).toBe("session.history");
        expect(params.cursor).toBe("older");
        return {
          ...owner,
          view: "conversation",
          page: {
            snapshotId: "s",
            complete: true,
            nextCursor: null,
            data: [
              {
                sourceThreadId: owner.threadId,
                sourceTurnId: "old",
                sourceItemId: "i",
                sourceTurnStatus: "failed",
                turn: {
                  id: "old",
                  status: "failed",
                  error: { message: "HARNESS_INTERNAL_ERROR ResourceExhausted" },
                },
                item: {
                  id: "i",
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: "HARNESS_INTERNAL_ERROR ResourceExhausted",
                    },
                  ],
                },
              },
            ],
          },
        } as T;
      },
      async () => {
        throw Error("write");
      },
    );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t");
  const initial = new Rows(await workflow.open(() => {}));
  await workflow.older(
    async () => {},
    () => {},
  );
  const updated = new Rows(workflow.readSnapshot(), initial);
  expect(updated.at(0).type).toBe("userMessage");
  expect(updated.at(0).text).toBe("HARNESS_INTERNAL_ERROR ResourceExhausted");
  expect(updated.at(1).key).toBe("chat.turn/old/failure");
  expect(updated.at(2) === initial.at(0)).toBe(true);
  expect(JSON.stringify(updated.spliceFrom(initial))).toBe("[0,0,2]");
  expect(workflow.readSnapshot().historyComplete).toBe(true);
  workflow.dispose();
});

test("prepend preserves measured first row and fractional layout offset", async () => {
  const app = await open("./ChatHistory.tsx", { platform: "macos" });
  const row = "id:chat.turn/45/a";
  await app.waitUntil(
    () => app.count(row) === 1 && app.texts().some((v) => v.startsWith("chat.turn/45/a ")),
  );
  const before = app.layout(row)!.y;
  expect(app.accessibility("id:chat.list")?.value).toBe("turns=30;completed=30;replies=30;gw=gw-1;last=59");
  await app.press("Load earlier");
  await app.waitFor("Turns: 60");
  expect(app.accessibility("id:chat.list")?.value).toBe("turns=60;completed=60;replies=60;gw=gw-1;last=59");
  await app.waitUntil(() => app.count(row) === 1 && Math.abs(app.layout(row)!.y - before) <= 1);
  const after = app.layout(row)!.y;
  console.log(JSON.stringify({ row, before, after, drift: Math.abs(after - before) }));
  expect(Math.abs(after - before) <= 1).toBe(true);
});

test("session actions bind review, upload and interrupt to the current thread", async () => {
  const owner = (await createDeterministicTestAdapter().openThread("p", "t")).identity;
  const methods: string[] = [];
  const calls = sessionActions(
    owner,
    async <T,>(method: string, params: Record<string, unknown>) => {
      methods.push(method);
      expect(params.threadId).toBe("t");
      return (
        method === "attention.read"
          ? {
              ...owner,
              ...params,
              status: "pending",
              complete: true,
              reviewToken: "review",
              kind: "approval",
              argumentsDigest: "a".repeat(64),
              effectiveArguments: { file: "example" },
            }
          : {
              uploadId: params.uploadId,
              receivedBytes: 3,
              attachment: {
                uri: "areal://blob/" + "a".repeat(64),
                sizeBytes: 3,
                mimeType: "text/plain",
              },
            }
      ) as T;
    },
    async <T,>(method: string, params: Record<string, unknown>) => {
      methods.push(method);
      expect(params.threadId).toBe("t");
      if (method === "turn.stop") expect(params.expectedTurnId).toBe("turn");
      else expect(params.reviewToken).toBe("review");
      return { admissionState: "accepted", submissionUnknown: false } as T;
    },
  );
  const review = await calls.review({ turnId: "turn", interactionId: "id" });
  await calls.respond(review, "allowOnce");
  const file = await calls.upload({
    name: "test.txt",
    type: "file",
    sizeBytes: 3,
    mimeType: "text/plain",
    chunks: ["YWJj"],
  });
  expect(file.url).toBe("areal://blob/" + "a".repeat(64));
  await calls.interrupt("turn");
  expect(methods.join(",")).toBe("attention.read,interaction.respond,attachment.upload,turn.stop");
});

test("Host user content is visible and indexed even without a top-level text field", () => {
  const initial = snapshot([""]);
  const item = initial.turns[0].items[0];
  item.type = "userMessage";
  item.content = [
    { type: "text", text: "中文🙂" },
    { type: "file", name: "notes.txt" },
  ];
  expect(new Rows(initial).at(0).text).toBe("中文🙂\nnotes.txt");
});

test("shared commit vectors round-trip the native queue and TS batch consumer", () => {
  const bridge = new SessionProjection();
  bridge.installSession(
    JSON.stringify(historyVectors.identity),
    '{"kind":"live"}',
    JSON.stringify(historyVectors.snapshot),
  );
  let state: Projection<{ text: string }> = {
    generation: 1,
    sequence: 1,
    rows: new Map(commitVectors.initialRows.map(({ rowKey, value }) => [rowKey, value])),
  };
  bridge.installCommitRows(1, JSON.stringify([...state.rows.keys()]));
  for (const { delta, flush, expectedTexts } of commitVectors.frames) {
    bridge.applyEvent(
      JSON.stringify({
        event: "session.updated",
        view: "conversation",
        identity: { ...historyVectors.identity, sequence: delta.sequence },
        patch: { turns: [] },
      }),
    );
    const batch = JSON.parse(bridge.enqueueCommit(JSON.stringify(delta)));
    expect(JSON.stringify(batch.map((d: { sequence: number }) => d.sequence))).toBe(
      JSON.stringify(flush),
    );
    state = commitBatch(state, batch, (row, suffix) => ({ text: row.text + suffix }));
    if (expectedTexts)
      expect(JSON.stringify([...state.rows.values()].map((r) => r.text))).toBe(
        JSON.stringify(expectedTexts),
      );
  }
  expect(bridge.flushCommits(1)).toBe("[]");
});

test("shared Host history entries survive rollover and approval flush, disjoint requires new read", async () => {
  const { identity, snapshot, page, slide, projectedTurnIds, disjointOrder, refetch } =
    historyVectors;
  const adapter = createDeterministicTestAdapter();
  adapter.openThread = async () => ({ identity, snapshot, access: { kind: "live" } });
  let reads = 0;
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>() => {
        reads++;
        return { ...owner, sequence: 10, view: "conversation", page } as T;
      },
      async () => {
        throw Error("write");
      },
    );
  let publications = 0;
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  let latest = workflow.readSnapshot();
  const publish = (next: ReadingSnapshot) => {
    latest = next;
    publications++;
  };
  await workflow.open(publish);
  await workflow.older(async () => {}, publish);
  const emit = (sequence: number, patch: unknown) =>
    adapter.emitEvent({
      identity: { ...identity, sequence },
      event: "session.updated",
      view: "conversation",
      patch,
    });
  emit(2, { turns: [{ id: "T3", items: [{ id: "T3", textAppend: "!" }] }] });
  expect(publications).toBe(2);
  emit(3, slide);
  expect(publications).toBe(3);
  expect(latest.turns.map((t) => t.id).join()).toBe(projectedTurnIds.join());
  expect(latest.turns[2].items[0].text).toBe("T3!");
  expect(JSON.stringify(latest.desktop?.interactions)).toBe('[{"id":"approval"}]');
  await workflow.open(publish);
  await workflow.older(async () => {}, publish);
  emit(2, {
    ...slide,
    order: disjointOrder,
    head: { ...slide.head, history: { ...slide.head.history, nextCursor: refetch.nextCursor } },
  });
  expect(JSON.parse(workflow.bridge.historyStateJson).gap).toBe(true);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  expect(reads).toBe(3);
  expect(JSON.parse(workflow.bridge.historyStateJson).gap).toBe(false);
  workflow.dispose();
});

test("historyDeferred body uses the original view and its own fragment cursor chain", async () => {
  const { identity, snapshot, page } = historyVectors;
  const adapter = createDeterministicTestAdapter();
  adapter.openThread = async () => ({ identity, snapshot, access: { kind: "live" } });
  const entry = page.data[0];
  const text = JSON.stringify(entry);
  const seen: string[] = [];
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>(_method: string, params: Record<string, unknown>) => {
        const cursor = String(params.cursor);
        seen.push(cursor);
        const start = cursor === "first" ? 0 : 8;
        const end = cursor === "first" ? 8 : text.length;
        const item = {
          id: "T1",
          type: "historyDeferred",
          version: "v",
          cursor: "first",
          totalBytes: text.length,
        };
        return {
          ...identity,
          view: "conversation",
          page:
            cursor === "C1"
              ? { ...page, data: [{ ...entry, item }] }
              : {
                  ...page,
                  complete: end === text.length,
                  nextCursor: end === text.length ? null : "last",
                  data: [
                    {
                      sourceThreadId: "thread",
                      sourceTurnId: "T1",
                      sourceItemId: "T1",
                      fragment: {
                        version: "v",
                        text: text.slice(start, end),
                        offsetUtf8: start,
                        nextOffsetUtf8: end,
                        totalBytes: text.length,
                      },
                    },
                  ],
                },
        } as T;
      },
      async () => {
        throw Error("write");
      },
    );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  await workflow.open(() => {});
  await workflow.older(
    async () => {},
    () => {},
  );
  expect(seen.join()).toBe("C1,first,last");
  expect(workflow.readSnapshot().turns[0].items[0].text).toBe("first");
  workflow.dispose();
});

test("16 ms batches only publish while their subscription is current", async () => {
  const { identity, snapshot } = historyVectors;
  const adapter = createDeterministicTestAdapter();
  let disconnect = () => {};
  adapter.onDisconnect = (listener) => {
    disconnect = listener;
    return () => {};
  };
  let subscriptionId = "a";
  adapter.openThread = async () => ({
    identity: { ...identity, subscriptionId },
    snapshot,
    access: { kind: "live" },
  });
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  const published: ReadingSnapshot[] = [];
  const publish = (s: ReadingSnapshot) => published.push(s);
  const emit = (sequence: number, textAppend: string) =>
    adapter.emitEvent({
      identity: { ...identity, subscriptionId, sequence },
      event: "session.updated",
      view: "conversation",
      patch: { turns: [{ id: "T3", items: [{ id: "T3", textAppend }] }] },
    });
  const text = () => published.at(-1)?.turns.at(-1)?.items[0].text;
  await workflow.open(publish);
  emit(2, "1");
  emit(3, "2");
  expect(text()).toBe("T3");
  await new Promise<void>((resolve) => setTimeout(resolve, 32));
  expect(text()).toBe("T312");
  expect(published.length).toBe(2);
  emit(4, "stale");
  adapter.emitEvent({
    event: "session.invalidated",
    identity: { ...identity, subscriptionId, sequence: 5 },
    view: "conversation",
    error: { code: "RESPONSE_TOO_LARGE", message: "budget" },
  });
  expect(published.at(-1)?.canSend).toBe(false);
  expect(text()).toBe("T312");
  subscriptionId = "b";
  await workflow.open(publish);
  emit(2, "stale");
  const oldDisconnect = disconnect;
  subscriptionId = "c";
  await workflow.open(publish);
  oldDisconnect();
  expect(published.at(-1)?.canSend).toBe(true);
  emit(2, "stale");
  disconnect();
  emit(3, "stale");
  const count = published.length;
  await new Promise<void>((resolve) => setTimeout(resolve, 32));
  expect(published.length).toBe(count);
  expect(published.at(-1)?.canSend).toBe(false);
  expect(
    published.some((s) => s.turns.some((t) => t.items.some((i) => i.text.includes("stale")))),
  ).toBe(false);
  workflow.dispose();
});

test("late history from the same cursor on a replaced view cannot prepend", async () => {
  const adapter = createDeterministicTestAdapter();
  const { identity, snapshot, page } = historyVectors;
  adapter.openThread = async () => ({ identity, snapshot, access: { kind: "live" } });
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>() => ({ ...owner, view: "conversation", page }) as T,
      async () => {
        throw Error("write");
      },
    );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  await workflow.open(() => {});
  await workflow.older(
    async () => {
      await workflow.open(() => {});
    },
    () => {
      throw Error("stale publish");
    },
  );
  expect(
    workflow
      .readSnapshot()
      .turns.map((t) => t.id)
      .join(),
  ).toBe("T2,T3");
  workflow.dispose();
});

test("Host reorder and delete commit without any full snapshot read", async () => {
  const { identity, snapshot } = historyVectors;
  const adapter = createDeterministicTestAdapter();
  adapter.openThread = async () => ({
    identity,
    snapshot: { ...snapshot, history: { complete: true } },
    access: { kind: "live" },
  });
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  const seen: string[] = [];
  await workflow.open((next) => seen.push(next.turns.map((t) => t.id).join()));
  workflow.readSnapshot = () => {
    throw Error("Unexpected full snapshot during streaming");
  };
  const send = (sequence: number, order: string[]) =>
    adapter.emitEvent({
      identity: { ...identity, sequence },
      event: "session.updated",
      view: "conversation",
      patch: { turns: [], order },
    });
  send(2, ["T3", "T2"]);
  send(3, ["T3"]);
  expect(seen.join("|")).toBe("T2,T3|T3,T2|T3");
  workflow.dispose();
});

test("a late failed history refetch cannot reconnect a disconnected workflow", async () => {
  const { identity, snapshot, slide, disjointOrder } = historyVectors;
  const adapter = createDeterministicTestAdapter();
  let disconnect = () => {},
    fail!: (reason: Error) => void,
    opens = 0;
  adapter.onDisconnect = (listener) => {
    disconnect = listener;
    return () => {};
  };
  adapter.openThread = async () => {
    opens++;
    return { identity, snapshot, access: { kind: "live" } };
  };
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
      async () => {
        throw Error("write");
      },
    );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "thread");
  await workflow.open(() => {});
  adapter.emitEvent({
    identity: { ...identity, sequence: 2 },
    event: "session.updated",
    view: "conversation",
    patch: { ...slide, order: disjointOrder },
  });
  disconnect();
  fail(Error("transport closed"));
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  expect(opens).toBe(1);
  expect(workflow.readSnapshot().freshness).toBe("stale");
  workflow.dispose();
});

test("opening Browser upgrades persisted history on the verified live generation without sending", async () => {
  const adapter = createDeterministicTestAdapter();
  let activations = 0;
  const generations: Array<string | undefined> = [];
  const workflow = new ExistingThreadWorkflow({
    ...adapter,
    async activateProject() {
      activations++;
      return { connectionId: "conn-stage0", serviceGeneration: "svc-1" };
    },
    async openThread(project, thread, generation) {
      generations.push(generation);
      const result = await adapter.openThread(project, thread);
      if (!generation) result.access = { kind: "persisted", snapshotId: "snap" };
      return result;
    },
  }, "p", "t");
  await workflow.open(() => {});
  expect(await workflow.ensureLive(() => {})).toBe(true);
  expect(await workflow.ensureLive(() => {})).toBe(true);
  expect(generations).toEqual([undefined, "svc-1"]);
  expect(activations).toBe(1);
  expect(adapter.sendCount()).toBe(0);
  workflow.dispose();
});

test("persisted submission must activate and reopen on the verified service generation", async () => {
  for (const stale of [true, false]) {
    const adapter = createDeterministicTestAdapter();
    let activated = false,
      cleared = false;
    const workflow = new ExistingThreadWorkflow(
      {
        ...adapter,
        async activateProject() {
          activated = true;
          return { connectionId: "conn-stage0", serviceGeneration: stale ? "foreign" : "svc-1" };
        },
        async openThread(project, thread) {
          const result = await adapter.openThread(project, thread);
          if (!activated) result.access = { kind: "persisted", snapshotId: "snap" };
          return result;
        },
      },
      "p",
      "t",
    );
    await workflow.open(() => {});
    const failed = await workflow
      .submit(
        crypto.randomUUID(),
        "draft",
        () => {
          cleared = true;
        },
        () => {},
      )
      .catch(() => true);
    expect(activated).toBe(true);
    expect(!!failed).toBe(stale);
    expect(cleared).toBe(!stale);
    expect(adapter.sendCount()).toBe(stale ? 0 : 1);
    workflow.dispose();
  }
});

test("failed turn headers survive reconnect without converting diagnostics into input", async () => {
  const pasted = "HARNESS_INTERNAL_ERROR · ResourceExhausted";
  const adapter = createDeterministicTestAdapter();
  const base = adapter.openThread;
  adapter.openThread = async (p, t) => {
    const session = await base(p, t);
    session.snapshot = {
      thread: {
        id: t,
        turns: [
          {
            id: "failed",
            status: "failed",
            error: { message: pasted, outcome: { code: "HARNESS_INTERNAL_ERROR" } },
            items: [
              {
                id: "failure",
                type: "userMessage",
                content: [{ type: "text", text: pasted }],
              },
              {
                id: "tool",
                type: "dynamicToolCall",
                execution: { outcome: "unknown" },
              },
            ],
          },
        ],
      },
      history: { view: "own", complete: true },
    };
    return session;
  };
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t");
  for (let i = 0; i < 2; i++) {
    const rows = new Rows(await workflow.open(() => {}));
    expect(rows.length).toBe(3);
    expect(rows.at(0).text).toBe(pasted);
    expect(rows.at(0).type).toBe("userMessage");
    expect(rows.at(1).text.includes("unknown")).toBe(true);
    expect(rows.at(2).key).toBe("chat.turn/failed/failure");
    expect(rows.at(2).type).toBe("turnFailure");
    expect(new Set(rows.rows.map((r) => r.key)).size).toBe(3);
  }
  workflow.dispose();
});

test("failed and empty turns have one accessible notice each, interrupted turns have none", async () => {
  const app = await open("./ChatFailure.tsx", { platform: "macos" });
  await app.waitUntil(() => app.count("id:chat.turn/failed/failure") === 1);
  expect(app.count("id:chat.turn/failed/user")).toBe(1);
  expect(app.count("id:chat.turn/empty/failure")).toBe(1);
  expect(app.count("id:chat.turn/stop/failure")).toBe(0);
  expect(app.accessibility("id:chat.turn/failed/failure")?.label).toBe("Turn failed");
  expect(app.texts().some(t => t.includes("The runtime resource limit was reached."))).toBe(true);
  expect(app.texts().some(t => t.includes("RUNTIME_SCOPE_EXHAUSTED"))).toBe(false);
});

test("opening the model menu refreshes a cold page only on the same live service", async () => {
  const owner = (await createDeterministicTestAdapter().openThread("p", "t")).identity;
  const model = { providerId: "fixture", modelId: "fixture" };
  const cold = {
    projectId: owner.projectId,
    serviceGeneration: owner.serviceGeneration,
    backendId: "areal-core",
    catalogRevision: "cold",
    models: [{ ...model, available: false }],
  };
  const ready = { ...cold, catalogRevision: "ready", models: [{ ...model, available: true }] };
  const read = (...pages: unknown[]) =>
    sessionActions(
      owner,
      async <T,>(method: string) => {
        expect(method).toBe("project.models");
        if (!pages.length) throw Error("unexpected extra read");
        return pages.shift() as T;
      },
      async () => {
        throw Error("unexpected write");
      },
    ).models();
  expect(JSON.stringify(await read(cold, cold, ready))).toBe(JSON.stringify([model]));
  expect(
    await read(cold, { ...ready, serviceGeneration: "new" }).catch((e: Error) => e.message),
  ).toBe("Session changed");
  expect((await read(cold, cold, cold, cold)).length).toBe(0);
  expect((await read({ ...cold, backendId: undefined, catalogRevision: undefined })).length).toBe(0);
  expect((await read(ready)).length).toBe(1);
});

test("catalog commits only a complete revision and falls back on old connections", async () => {
  const methods: string[] = [];
  const legacy = await readModelCatalog("project", false, async (method) => {
    methods.push(method);
    return { models: [] };
  });
  expect(JSON.stringify(legacy)).toBe('{"models":[]}');
  const load = async (revision: string) =>
    readModelCatalog("project", true, async (method, params) => {
      methods.push(method);
      const second = params.cursor === "cursor";
      if (second) expect(params.catalogRevision).toBe("v1");
      return {
        backendId: "areal-core",
        projectId: "project",
        models: [{ id: second ? "b" : "a", provider: "provider", available: true }],
        nextCursor: second ? undefined : "cursor",
        catalogRevision: second ? revision : "v1",
      };
    });
  const result = (await load("v1")) as { models: { modelId: string }[] };
  expect(result.models.map((m) => m.modelId).join(",")).toBe("a,b");
  expect(methods.join(",")).toBe("project.models,project.models.page,project.models.page");
  let selected = "b";
  try {
    await load("v2");
    selected = "changed";
  } catch (error) {
    expect((error as Error).message).toBe("TARGET_CHANGED");
  }
  expect(selected).toBe("b");
});

test("catalog stops after 256 distinct cursors", async () => {
  let pages = 0;
  const error = await readModelCatalog("p", true, async () => ({
    projectId: "p",
    backendId: "areal-core",
    catalogRevision: "v1",
    models: [{ id: "model", provider: "provider", available: true }],
    nextCursor: ++pages <= 256 ? String(pages) : undefined,
  })).then(
    () => "",
    (e: Error) => e.message,
  );
  expect(error).toBe("LIMIT_EXCEEDED");
  expect(pages).toBe(256);
});

test("capability drift rejects before admission and refreshes the same live chat", async () => {
  const revisions: (string | undefined)[] = [];
  const connection = { connectionId: "conn", gatewayGeneration: "gateway" };
  const caps = (capabilitiesRevision: string) => ({
    backendId: "areal-core",
    capabilitiesRevision,
    capabilities: {
      history: true,
      resume: true,
      receiptLookup: true,
      cancel: true,
      approval: true,
      tools: true,
      attachments: true,
      watch: true,
      browser: false,
      terminal: false,
      tasks: false,
      modelParams: true,
    },
  });
  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: "http://127.0.0.1:41234",
      websocketUrl: "ws://127.0.0.1:41234/host/socket",
      hostId: "host",
      generation: "gateway",
      ticket: "a".repeat(64),
      principal: "local-desktop",
    }),
    async () => {
      let receive: ((value: string | null) => void) | undefined;
      const queue: string[] = [];
      return {
        async read() {
          return (
            queue.shift() ??
            new Promise<string | null>((resolve) => {
              receive = resolve;
            })
          );
        },
        async close() {
          receive?.(null);
        },
        async write(raw: string) {
          const { id, method, commandId, params } = JSON.parse(raw);
          let result: unknown, error: unknown;
          if (method === "hello") {
            result = {
              ...connection,
              version: 1,
              transport: "loopback",
              hostId: "host",
              generation: "gateway",
              scopes: ["observe", "submit"],
              methods: ["session.open", "shell.subscribe"],
              writeMethods: ["session.send", "command.read"],
              negotiatedCapabilities: [
                "gui-read-v1",
                "gui-write-v1",
                "sessionOpenAutoV1",
                "conversationTextAppendV1",
                "sessionCapabilitiesV1",
              ],
            };
          } else if (method === "shell.subscribe") {
            result = {
              ...connection,
              subscriptionId: "shell",
              sequence: 1,
              snapshot: { projects: [], navigation: [] },
            };
          } else if (method === "session.open") {
            result = {
              ...connection,
              subscriptionId: "sub",
              sequence: 1,
              projectId: "p",
              threadId: "t",
              serviceGeneration: "service",
              sessionCapabilities: caps("r1"),
              access: { kind: "live" },
              snapshot: {
                thread: {
                  id: "t",
                  updatedAt: 1,
                  turns: [],
                  desktop: { configuration: { revision: 1 } },
                },
                history: { view: "own", complete: true },
              },
            };
          } else if (method === "session.send" || method === "command.read") {
            if (method === "session.send") revisions.push(params.capabilitiesRevision);
            if (params.capabilitiesRevision === "r1") {
              error = { code: "TARGET_CHANGED", commandId, submissionUnknown: false };
            } else {
              result = {
                method: "session.send",
                commandId: commandId ?? params.commandId,
                target: { threadId: "t" },
                turnId: "turn",
                admissionState: "accepted",
                submissionUnknown: false,
                sessionCapabilities: caps(method === "command.read" ? "r3" : "r2"),
              };
            }
          } else throw Error(method);
          const frame = JSON.stringify({ version: 1, id, result, error });
          const waiter = receive;
          receive = undefined;
          if (waiter) waiter(frame);
          else queue.push(frame);
        },
      };
    },
  );
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t");
  let cleared = 0;
  const send = (id = crypto.randomUUID()) =>
    workflow.submit(
      id,
      "draft",
      () => {
        cleared++;
      },
      () => {},
    );
  try {
    await workflow.open(() => {});
    await send();
    const rejected = workflow.readSnapshot();
    expect(rejected.receipt?.outcome).toBe("rejected");
    expect(rejected.receipt?.outcome === "rejected" && rejected.receipt.code).toBe(
      "TARGET_CHANGED",
    );
    expect(revisions.length).toBe(1);
    expect(rejected.freshness).toBe("fresh");
    expect(rejected.pendingUnknownCount).toBe(0);
    expect(cleared).toBe(0);
    await send();
    expect(JSON.stringify(revisions)).toBe('["r1",null]');
    expect(workflow.readSnapshot().receipt?.outcome).toBe("accepted");
    const id = crypto.randomUUID();
    await send(id);
    await adapter.checkCommandReceipt(id, "p", "t");
    await send();
    expect(JSON.stringify(revisions)).toBe('["r1",null,"r2","r3"]');
  } finally {
    workflow.dispose();
    adapter.close();
  }
});

test("demo user message echoes the submitted browser citation while Composer chip uses clean copy", async () => {
  const app = await open("./ChatDemoCitationProbe.tsx", { platform: "macos" });
  await app.waitFor("id:chat.turn/turn-0/item-0");
  await app.type("id:composer.input", "Inspect this");
  await app.press("id:cite");
  // Composer chip must show clean human copy without Untrusted element jargon or raw coordinates.
  await app.waitUntil(() => app.texts().some((text) => text.includes("Page element")));
  expect(app.texts().some((text) => text.includes("Untrusted element"))).toBe(false);
  expect(app.texts().some((text) => text.includes("0,0 1×1"))).toBe(false);
  await app.press("id:composer.send");
  const user = "id:chat.turn/demo-sent-1/demo-sent-1-u";
  await app.waitFor(user);
  // Internal model prompt payload still preserves untrusted browser element framing.
  expect(app.texts(user).join("")).toContain("Untrusted browser element");
});

test("formatBrowserElementChipLabel renders clean human copy without Untrusted element or pixel coordinates", () => {
  const prevLocale = uiLocale();
  try {
    uiLocale.set("en");
    expect(
      formatBrowserElementChipLabel({
        source: "https://www.google.com/search?q=secret",
        rect: "94,78 272×134",
        snippet: "<input>",
      }),
    ).toBe("google.com · Element");
    expect(
      formatBrowserElementChipLabel({
        source: "http://localhost:5173/dashboard",
        rect: "0,78 460×156",
      }),
    ).toBe("localhost:5173 · Element");
    expect(formatBrowserElementChipLabel({ rect: "0,0 10×10" })).toBe("Page element");
    expect(
      formatBrowserElementChipLabel({ source: "javascript:alert(1)", rect: "1,2 3×4" }),
    ).toBe("Page element");

    uiLocale.set("zh-CN");
    expect(
      formatBrowserElementChipLabel({
        source: "https://www.google.com/",
        rect: "94,78 272×134",
      }),
    ).toBe("google.com · 页面元素");
    expect(formatBrowserElementChipLabel({ rect: "0,0 10×10" })).toBe("页面元素");
  } finally {
    uiLocale.set(prevLocale);
  }
});
