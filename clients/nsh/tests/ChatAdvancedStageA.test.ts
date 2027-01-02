import { expect, test } from "nsh/test";
import { createAdvancedChat } from "../features/chat/advancedController";
import {
  fixtureTranscript,
  fixtureTurn,
  fixtureFeedback,
  advancedFixtures,
} from "../features/chat/advancedFixtures";
import {
  inheritedTurns,
  modelTrajectory,
  selectionQuote,
  turnIndex,
  turnUsage,
  visibleTurn,
} from "../features/chat/advancedProjection";
import type { ShellHostAdapter } from "../features/chat/types";

type Data = Record<string, unknown>;
const target = { turnId: "turn", itemId: "answer" };
function setup(name: string) {
  const identity = {
    threadId: "thread",
    projectId: "project",
    subscriptionId: "sub",
    gatewayGeneration: "g",
    serviceGeneration: "s",
    connectionId: "c",
    sequence: 0,
  };
  const owner = {
    identity,
    hostId: name,
    principal: "local",
    alias: { projectId: "alias", sourceId: "source" },
  };
  const calls: { method: string; params: Data; id?: string }[] = [];
  const mock = {
    async read(_method: string, _params: Data): Promise<unknown> {
      return {};
    },
    async write(_method: string, _params: Data, _id: string): Promise<unknown> {
      throw Error("lost");
    },
    live: true,
  };
  const host = {
    request: (method: string, params: Data) => mock.read(method, params),
    authority: () => owner,
    composerLive: (i: typeof identity) => mock.live && i === identity,
    workbenchRead: (method: string, params: Data) => {
      calls.push({ method, params });
      return mock.read(method, params);
    },
    workbenchWrite: (method: string, params: Data, { commandId: id }: { commandId: string }) => {
      calls.push({ method, params, id });
      return mock.write(method, params, id);
    },
  } as unknown as ShellHostAdapter;
  const mount = () => createAdvancedChat(host, owner, fixtureTranscript);
  return { owner, calls, mock, mount, c: mount() };
}
function outcome(id: string, fork = false) {
  const method = fork ? "areal/thread/fork" : "areal/turn/submit",
    threadId = fork ? "child" : "thread";
  return {
    outcomes: {
      [id]: {
        method,
        threadId,
        turnId: "edited",
        sourceThreadId: "thread",
        status: "completed",
        accepted: true,
        operation: { requestId: id, method, target: { kind: "thread", threadId } },
      },
    },
  };
}
test("edit draft survives remount, rejects stale config and restores original on cancel", async () => {
  const { c, mount, calls } = setup("draft");
  let count = 0;
  const off = c.subscribe(() => count++);
  expect(c.beginEdit()).toBe(true);
  c.changeEdit("new");
  off();
  c.dispose();
  expect(count).toBe(2);
  const next = mount();
  expect(next.snapshot().edit?.text).toBe("new");
  next.update({ ...fixtureTranscript, configuration: { revision: 4 } });
  expect(await next.submitEdit()).toBe(false);
  expect(calls.length).toBe(0);
  next.cancelEdit();
  next.beginEdit();
  expect(next.snapshot().edit?.text).toBe("Read the guide");
  next.dispose();
});
test("edit excludes queue, busy, goal, side, stale and inherited prompts", () => {
  const { c } = setup("disabled");
  for (const patch of [
    { archived: true },
    { activeGoal: true },
    { parentThreadId: "parent" },
    { conversationKind: "side" },
    { pending: true },
    { busy: true },
    { writable: false },
    { turns: fixtureTranscript.turns.slice(0, 1) },
    { queue: { revision: 1, paused: false, items: [{ id: "q", status: "running", input: [] }] } },
  ]) {
    c.update({ ...fixtureTranscript, ...patch });
    expect(c.beginEdit()).toBe(false);
  }
  c.dispose();
});
test("lost edit only checks original request, scopes by generation, retains optimistic text", async () => {
  const { c, mount, mock, calls, owner } = setup("edit");
  c.beginEdit();
  c.changeEdit("changed");
  expect(await c.submitEdit()).toBe(false);
  const id = calls[0].id!;
  expect(JSON.stringify(calls[0].params.request)).toBe(
    JSON.stringify({
      itemId: "question",
      text: "changed",
      expectedTurnId: "turn",
      expectedConfigRevision: 3,
      attachments: [],
      mcpContent: [],
      projectId: "alias",
      requestId: id,
      threadId: "thread",
    }),
  );
  c.dispose();
  const next = mount();
  expect(next.snapshot().optimisticText).toBe("changed");
  next.cancelEdit();
  expect(await next.submitEdit()).toBe(false);
  mock.read = async () => outcome("foreign");
  expect(await next.check("editMessage")).toBe(false);
  mock.read = async () => outcome(id);
  expect(await next.check("editMessage")).toBe(true);
  expect(next.snapshot().editedTurnId).toBe("edited");
  expect(next.snapshot().edit).toBe(undefined);
  expect(calls.filter((r) => r.id).length).toBe(1);
  expect(
    calls
      .slice(1)
      .every(
        (r) => r.params.command === "reconcile" && (r.params.request as Data).requestId === id,
      ),
  ).toBe(true);
  next.dispose();
  owner.identity = { ...owner.identity, gatewayGeneration: "g2" };
  const fresh = mount();
  expect(fresh.snapshot().editedTurnId).toBe(undefined);
  fresh.dispose();
});
test("rejected edit keeps draft and allows explicit retry only", async () => {
  const { c, mock, calls } = setup("reject");
  mock.write = async () => {
    throw Object.assign(Error("offline"), { notDispatched: true });
  };
  c.beginEdit();
  c.changeEdit("retry");
  await c.submitEdit();
  expect(c.snapshot().operations[0].state).toBe("settled");
  expect(c.snapshot().edit?.text).toBe("retry");
  mock.write = async () => {
    throw Error("lost");
  };
  mock.read = async () => outcome(calls[1].id!);
  expect(await c.submitEdit()).toBe(true);
  expect(calls[0].id === calls[1].id).toBe(false);
  c.dispose();
});
test("edit allows empty text when retained attachments or MCP items exist and blocks empty text without them", async () => {
  const { c, calls, mock } = setup("attachment-only-edit");
  // Without retained parts, blank text is rejected.
  c.beginEdit();
  c.changeEdit("   ");
  expect(await c.submitEdit()).toBe(false);
  expect(calls.length).toBe(0);
  c.cancelEdit();

  // With a retained attachment, clearing text still submits with retained attachments and preserves UNKNOWN lock.
  const withAttachment = {
    ...fixtureTranscript,
    turns: [
      ...fixtureTranscript.turns.slice(0, -1),
      {
        ...fixtureTranscript.turns[fixtureTranscript.turns.length - 1],
        items: [
          {
            id: "question",
            type: "userMessage",
            text: "Caption",
            content: [
              { type: "text", text: "Caption" },
              { type: "image", url: "file:///tmp/screenshot.png", name: "screenshot.png", mimeType: "image/png" },
            ],
          },
          fixtureTranscript.turns[fixtureTranscript.turns.length - 1].items[1],
        ],
      },
    ],
  };
  c.update(withAttachment);
  expect(c.beginEdit()).toBe(true);
  c.changeEdit("");
  expect(await c.submitEdit()).toBe(false);
  expect(calls.length).toBe(2); // write + reconcile check on UNKNOWN
  const writeReq = calls[0].params.request as Data;
  expect(writeReq.text).toBe("");
  expect(Array.isArray(writeReq.attachments) && writeReq.attachments.length === 1).toBe(true);
  expect(c.snapshot().operations[0].state).toBe("unknown");
  mock.read = async () => outcome(calls[0].id!);
  expect(await c.check("editMessage")).toBe(true);
  expect(c.snapshot().editedTurnId).toBe("edited");
  c.dispose();
});
test("fork accepts completed own turns, deduplicates, validates source before one-shot handoff", async () => {
  const { c, calls, mount, mock } = setup("fork");
  expect(await c.fork("previous")).toBe(false);
  await c.fork("turn");
  c.dispose();
  const next = mount();
  await next.fork("turn");
  expect(calls.length).toBe(1);
  const id = calls[0].id!;
  const receipt = outcome(id, true);
  receipt.outcomes[id].sourceThreadId = "other";
  mock.read = async () => receipt;
  expect(await next.check("fork")).toBe(false);
  mock.read = async () => outcome(id, true);
  expect(await next.check("fork")).toBe(true);
  expect(next.takeHandoff()?.threadId).toBe("child");
  expect(next.takeHandoff()).toBe(undefined);
  next.dispose();
});
test("late read and write on replaced mount cannot switch threads", async () => {
  const { c, mock, mount, calls } = setup("late");
  let resolve!: (v: unknown) => void;
  const deferred = new Promise((r) => {
    resolve = r;
  });
  mock.read = () => deferred;
  mock.write = () => deferred;
  const a = c.readAvailability(),
    b = c.fork("turn");
  c.dispose();
  const next = mount();
  const id = calls[1].id!;
  resolve({
    commandId: id,
    method: "desktop.command",
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: { requestId: id, threadId: "child" },
  });
  await a;
  await b;
  expect(next.takeHandoff()).toBe(undefined);
  expect(next.snapshot().availability).toBe(undefined);
  expect(next.snapshot().operations[0].state).toBe("unknown");
  next.dispose();
});
test("feedback only accepts matching draft, locks submitted id and checks command.read without replay", async () => {
  const { c, mock, mount, calls } = setup("feedback");
  mock.read = async () => advancedFixtures.snapshot.availability;
  await c.readAvailability();
  mock.write = async (method, params, commandId) => {
    if (params.operation === "submit") throw Error("lost");
    return {
      method,
      commandId,
      submissionUnknown: false,
      admissionState: "accepted",
      receipt: fixtureFeedback,
    };
  };
  expect(await c.rate(target, "up")).toBe(true);
  expect(await c.rate(target, "down")).toBe(true);
  c.reason(target, "why");
  c.dispose();
  const next = mount();
  expect(next.snapshot().feedback[0].reason).toBe("why");
  await next.submitFeedback(target);
  await next.submitFeedback(target);
  const last = calls.at(-1)!;
  expect(last.params.reason).toBe("why");
  expect(last.params.rating).toBe("down");
  const receipt = {
    ...fixtureFeedback,
    rating: "down",
    reason: "why",
    state: "submitted",
    receipt: { feedback_id: fixtureFeedback.id, rating: "down" },
  };
  const value = {
    commandId: last.id,
    method: "feedback.command",
    admissionState: "accepted",
    submissionUnknown: false,
    receipt,
  };
  mock.read = async () => ({ ...value, receipt: { ...receipt, itemId: "wrong" } });
  expect(await next.check("feedback")).toBe(false);
  mock.read = async () => value;
  expect(await next.check("feedback")).toBe(true);
  expect(calls.at(-1)?.method).toBe("command.read");
  expect(calls.at(-1)?.params.commandId).toBe(last.id);
  expect(await next.submitFeedback(target)).toBe(false);
  expect(calls.filter((r) => r.id).length).toBe(2);
  next.dispose();
});
test("usage is measured over generation time, incomplete and active turns are not fabricated", () => {
  expect(turnUsage(fixtureTurn)?.tokensPerSecond).toBe(60);
  expect(turnUsage(fixtureTurn)?.totalTokens).toBe(360);
  expect(turnUsage({ ...fixtureTurn, generation: null })?.partial).toBe(true);
  expect(turnUsage({ ...fixtureTurn, status: "inProgress" })).toBe(undefined);
  expect(turnUsage({ ...fixtureTurn, usage: null })).toBe(undefined);
});
test("stale usage and out of order trajectory reads cannot replace latest data", async () => {
  const { c, mock } = setup("read");
  let resolve!: (v: unknown) => void;
  const deferred = new Promise((r) => {
    resolve = r;
  });
  mock.read = () => deferred;
  const first = c.readTrajectory("previous");
  mock.read = async () => ({ records: [{ turn_id: "previous" }, { turn_id: "turn" }] });
  await c.readTrajectory("turn");
  resolve({ records: [] });
  await first;
  expect(c.snapshot().trajectory?.data.length).toBe(1);
  mock.read = async () => ({
    threadId: "thread",
    contextUsage: { basis: { configurationRevision: 4 } },
    sessionUsage: { scope: "ownTurns" },
  });
  expect(await c.readUsage()).toBe(false);
  expect(c.snapshot().reads.usage).toBe("failed");
  c.dispose();
});
test("navigation maps real rows and continuation without internal prompts", () => {
  const { c } = setup("rail");
  c.visible(1);
  expect(c.snapshot().active).toBe("turn");
  expect(c.jump("previous")?.firstVisibleKey).toBe("chat.turn/previous/initial");
  const index = turnIndex([{ ...fixtureTurn, continuedFromTurnId: "missing" }], []);
  expect(index[0].summary).toBe("");
  expect(index[0].continuation).toEqual({ kind: "turn", number: undefined });
  expect(visibleTurn(index, 0)).toBe(undefined);
  c.dispose();
});
test("selection handles reversed UTF16 offsets, multiline quoting, stale sessions and side delivery", () => {
  const { c } = setup("quote");
  const selection = {
    text: "🌏\r\nB",
    startUtf16: 5,
    endUtf16: 0,
    sourceSessionId: "thread",
    sourceRowId: "row",
  };
  expect(selectionQuote({ ...selection, endUtf16: 1 }, "composer")).toBe(undefined);
  c.select(selection, "side");
  expect(c.takeQuote()?.firstInput?.text).toBe("> 🌏\n> B\n\n");
  c.select({ ...selection, sourceSessionId: "other" }, "composer");
  expect(c.takeQuote()).toBe(undefined);
  c.dispose();
});
test("inherited grouping, model activity placement, tool pairs and opaque context suppression", () => {
  const groups = inheritedTurns(
    fixtureTurn.items.map((item) => ({
      sourceThreadId: "old",
      sourceTurnId: "turn",
      sourceItemId: item.id,
      sourceTurnStatus: "completed",
      turn: fixtureTurn,
      item,
    })),
  );
  expect(groups.length).toBe(1);
  expect(groups[0].items.length).toBe(4);
  const { steps } = modelTrajectory({
    ...fixtureTurn,
    items: [...fixtureTurn.items, { type: "modelContext", id: "private", text: "opaque" }],
  });
  expect(steps.map((s) => s.role).join(",")).toBe(
    "user,activity,reasoning,tool-call,tool-result,assistant",
  );
  expect(JSON.stringify(steps).includes("opaque")).toBe(false);
});
test("quote capture consumes only acknowledged references, enforcing Electron limits", () => {
  const { c } = setup("references");
  const add = (text: string) => {
    c.select(
      {
        sourceSessionId: "thread",
        sourceRowId: "answer",
        startUtf16: 0,
        endUtf16: text.length,
        text,
      },
      "composer",
    );
    return c.addReference();
  };
  expect(add("one")).toBe("added");
  expect(add("one")).toBe("duplicate");
  const captured = c.captureReferences();
  expect(captured.conversationQuotes[0].text).toBe("one");
  expect(add("two")).toBe("added");
  c.consumeReferences(captured.ids);
  expect(c.captureReferences().conversationQuotes[0].text).toBe("two");
  expect(add("a".repeat(8001))).toBe("single");
  expect(add("a".repeat(8000))).toBe("added");
  expect(add("b".repeat(8000))).toBe("total");
  c.dispose();
});
test("inherited UTF8 fragment continuity and immutable seed", async () => {
  const { owner, c, mock } = setup("history");
  c.update({ ...fixtureTranscript, conversationKind: "fork" });
  const source = { sourceThreadId: "parent", sourceTurnId: "original", sourceItemId: "user" };
  const json = JSON.stringify({
    ...source,
    sourceTurnStatus: "completed",
    turn: {},
    item: { id: "user", type: "userMessage", text: "历史记录" },
  });
  const cut = json.indexOf("记录"),
    prefix = json.slice(0, cut);
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  let corrupt = true;
  mock.read = async (_method, params) => {
    const last = !!params.cursor;
    return {
      ...owner.identity,
      view: "conversation",
      page: {
        snapshotId: "seed",
        complete: last,
        nextCursor: last ? null : "next",
        data: [
          {
            ...source,
            fragment: {
              offsetUtf8: last ? (corrupt ? prefix.length : bytes(prefix)) : 0,
              totalBytes: bytes(json),
              text: last ? json.slice(cut) : prefix,
            },
          },
        ],
      },
    };
  };
  expect(await c.readInherited("seed")).toBe(false);
  expect(c.snapshot().history).toBe(undefined);
  corrupt = false;
  expect(await c.readInherited("different")).toBe(false);
  expect(await c.readInherited("seed")).toBe(true);
  expect(c.snapshot().history?.turns[0].items[0].text).toBe("历史记录");
  c.dispose();
});
test("a replaced mount cannot change a new draft or publish an old read", async () => {
  const { c, mock, mount } = setup("overlap");
  let resolve!: (value: unknown) => void;
  mock.read = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = c.readAvailability();
  const next = mount();
  next.beginEdit();
  next.changeEdit("current");
  c.cancelEdit();
  resolve(advancedFixtures.snapshot.availability);
  expect(await pending).toBe(false);
  expect(next.snapshot().availability).toBe(undefined);
  expect(next.snapshot().edit?.text).toBe("current");
  c.dispose();
  next.dispose();
});
test("transport rejection must match this method and id, requestId alone never settles a fork", async () => {
  const { c, mock } = setup("reject-shape");
  mock.write = async (method, _, commandId) => {
    throw Object.assign(Error("failed"), { method, commandId, submissionUnknown: false });
  };
  await c.fork("turn");
  expect(c.snapshot().operations[0].state).toBe("settled");
  mock.write = async (method, _, commandId) => ({
    method,
    commandId,
    submissionUnknown: false,
    admissionState: "accepted",
    receipt: { requestId: commandId },
  });
  await c.fork("turn");
  expect(c.snapshot().operations[0].state).toBe("unknown");
  c.dispose();
});

test("lost live history settles and resumes on the same seed without replaying a fork", async () => {
  const { c, mock, calls, owner } = setup("history-flicker");
  const transcript = { ...fixtureTranscript, turns: [], conversationKind: "fork" };
  c.update(transcript);
  let fail!: () => void;
  mock.read = () => new Promise((_, reject) => { fail = () => reject(Error("lost")); });
  const loading = c.readInherited("seed");
  expect(c.snapshot().reads.history).toBe("loading");
  mock.live = false;
  fail();
  await loading;
  expect(c.snapshot().reads.history).toBe(undefined);
  let retries = 0;
  mock.read = async () => {
    retries++;
    return { ...owner.identity, view: "conversation", page: { snapshotId: "seed", complete: true, data: [] } };
  };
  mock.live = true;
  c.update(transcript);
  await new Promise(resolve => setTimeout(resolve, 0));
  c.update(transcript);
  expect(c.snapshot().history?.snapshotId).toBe("seed");
  expect(retries).toBe(1);
  expect(calls.length).toBe(0);
  c.dispose();
});

test("a late inherited page cannot replace the recovered subscription or start another page", async () => {
  const { c, mock, owner, mount, calls } = setup("history-successor");
  const transcript = { ...fixtureTranscript, turns: [], conversationKind: "fork" };
  let finish!: (value: unknown) => void;
  const old = { ...owner.identity };
  mock.read = () => new Promise(resolve => { finish = resolve; });
  c.update(transcript);
  const pending = c.readInherited("seed");
  owner.identity.subscriptionId = "successor";
  const next = mount();
  let reads = 0;
  mock.read = async () => {
    reads++;
    return { ...owner.identity, view: "conversation", page: { snapshotId: "seed", complete: true, data: [] } };
  };
  next.update(transcript);
  expect(await next.readInherited("seed")).toBe(true);
  finish({ ...old, view: "conversation", page: { snapshotId: "seed", nextCursor: "late", complete: false, data: [] } });
  expect(await pending).toBe(false);
  expect(next.snapshot().history?.snapshotId).toBe("seed");
  expect(next.snapshot().reads.history).toBe(undefined);
  expect(reads).toBe(1);
  expect(calls.length).toBe(0);
  c.dispose();
  next.dispose();
});

test("fork definite rejection surfaces safe Host error, clears pending lock, and dismisses cleanly while UNKNOWN preserves recovery lock", async () => {
  const { c, mock } = setup("fork-rejection-surface");
  mock.write = async (method, _, commandId) => {
    throw Object.assign(Error("COMMAND_FAILED"), {
      code: "COMMAND_FAILED",
      method,
      commandId,
      submissionUnknown: false,
    });
  };
  expect(await c.fork("turn")).toBe(false);
  expect(c.snapshot().operations[0].state).toBe("settled");
  expect(c.snapshot().forkError).toBe("COMMAND_FAILED");

  // Dismiss clears the error without affecting forkability
  c.dismissForkError();
  expect(c.snapshot().forkError).toBe(undefined);

  // Direct admissionState=rejected response also surfaces safe message/code
  mock.write = async (method, _, commandId) => ({
    method,
    commandId,
    submissionUnknown: false,
    admissionState: "rejected",
    receipt: { code: "FORBIDDEN", message: "Permission denied by Host." },
  });
  expect(await c.fork("turn")).toBe(false);
  expect(c.snapshot().operations[0].state).toBe("settled");
  expect(c.snapshot().forkError).toBe("Permission denied by Host.");

  // Genuine UNKNOWN clears prior error and keeps UNKNOWN recovery lock until reconciled
  mock.write = async () => {
    throw Error("transport lost");
  };
  expect(await c.fork("turn")).toBe(false);
  expect(c.snapshot().operations[0].state).toBe("unknown");
  expect(c.snapshot().forkError).toBe(undefined);

  mock.read = async () => {
    const reqId = c.snapshot().operations[0].requestId;
    const base = outcome(reqId, true);
    return {
      outcomes: {
        [reqId]: {
          ...base.outcomes[reqId],
          status: "failed",
          accepted: false,
          message: "INVALID_PARAMS",
        },
      },
    };
  };
  expect(await c.check("fork")).toBe(true);
  expect(c.snapshot().operations[0].state).toBe("settled");
  expect(c.snapshot().forkError).toBe("INVALID_PARAMS");
  c.dispose();
});

test("selection quote expires on deselect or remount while attached references survive", () => {
  const { c, mount } = setup("expire");
  const select = () => c.select({ text: "quoted", startUtf16: 0, endUtf16: 6,
    sourceSessionId: "thread", sourceRowId: "reply" }, "composer");
  select();
  expect(c.addReference()).toBe("added");
  select();
  expect(c.snapshot().quote?.part.text).toBe("quoted");
  c.clearQuote();
  expect(c.snapshot().quote).toBe(undefined);
  select();
  c.dispose();
  const reopened = mount();
  expect(reopened.snapshot().quote).toBe(undefined);
  expect(reopened.snapshot().references.length).toBe(1);
  reopened.dispose();
});
