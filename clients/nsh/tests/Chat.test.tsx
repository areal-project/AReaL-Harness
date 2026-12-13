import { expect, open, test } from "nsh/test";
import { SessionBridge } from "areal-nsh-native";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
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
  const bridge = new SessionBridge();
  const result = JSON.parse(
    bridge.sendReceipt(
      "host",
      "p",
      "t",
      "request",
      JSON.stringify({
        admissionState: "accepted",
        submissionUnknown: false,
        method: "session.send",
        commandId: "request",
        target: { threadId: "t" },
        receipt: { queueItemId: "queue" },
      }),
    ),
  );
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
          page: { complete: true, data: snapshot(["earlier"]).turns },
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

test("prepend preserves measured first row and fractional layout offset", async () => {
  const app = await open("./ChatHistory.tsx", { platform: "macos" });
  const row = "id:chat.turn/45/a";
  await app.waitUntil(
    () => app.count(row) === 1 && app.texts().some((v) => v.startsWith("chat.turn/45/a ")),
  );
  const before = app.layout(row)!.y;
  await app.press("Load earlier");
  await app.waitFor("Turns: 60");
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
              argumentsDigest: "digest",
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
