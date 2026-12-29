import { expect, it, vi } from "vite-plus/test";
import {
  enqueueDraft,
  failDraftsForCreation,
  forgetPendingDraft,
  listPipelinedPendingDrafts,
  markPipelinedStop,
  markPendingDraftStopOnAcceptance,
  savePendingDraft,
  nextUnknownDraftRequestId,
  popLastWaitingDraft,
  popWaitingDraftById,
  readOutbox,
  readRetainedPipelinedDraft,
  recoverPendingDraft,
  retainPipelinedPendingDrafts,
  retryDraft,
  savePipelinedPendingDraft,
  takeDraft,
  transferOutbox,
  transferPipelinedPendingDrafts,
  updateDraft,
  upsertDraft,
} from "./outbox.js";

function add(key: string, id: string, creationCommandId?: string) {
  enqueueDraft(key, {
    id,
    text: id,
    files: [],
    steer: id === "2",
    creationCommandId,
    context: { comments: [], references: [], skills: [], plugins: [] },
    status: "waiting",
  });
}

it("serializes one thread while another can advance independently", () => {
  for (const text of ["1", "2", "3"]) add("first", text);
  add("other", "4");
  expect(takeDraft("first")?.text).toBe("1");
  expect(takeDraft("first")).toBeUndefined();
  expect(takeDraft("other")?.text).toBe("4");
  updateDraft("other", "4");
  updateDraft("first", "1", { status: "failed" });
  expect(takeDraft("first")).toMatchObject({ text: "2", steer: true });
  retryDraft("first", "1");
  retryDraft("first", "1");
  updateDraft("first", "2");
  expect(takeDraft("first")?.text).toBe("3");
  updateDraft("first", "3");
  expect(takeDraft("first")?.text).toBe("1");
  updateDraft("first", "1");
  expect(takeDraft("first")).toBeUndefined();
});

it("never replays an unknown send or lets another send overwrite its receipt identity", () => {
  add("held", "1");
  add("held", "2");
  expect(takeDraft("held")?.text).toBe("1");
  updateDraft("held", "1", { status: "unknown", requestId: "original" });
  retryDraft("held", "1");
  expect(takeDraft("held")).toBeUndefined();
  updateDraft("held", "1");
  expect(takeDraft("held")?.text).toBe("2");
  updateDraft("held", "2");
});

it("transfers queued drafts from draft key to thread key in FIFO order and recalls last waiting item", () => {
  add("draft-slot", "first-follow");
  add("draft-slot", "second-follow");
  transferOutbox("draft-slot", "thread-slot");
  expect(takeDraft("draft-slot")).toBeUndefined();
  const recalled = popLastWaitingDraft("thread-slot");
  expect(recalled?.text).toBe("second-follow");
  expect(takeDraft("thread-slot")?.text).toBe("first-follow");
  updateDraft("thread-slot", "first-follow");
  expect(takeDraft("thread-slot")).toBeUndefined();
});

it("settles dependent drafts on creation failure and scopes transferOutbox strictly to succeeded creationCommandId", () => {
  add("draft-scoped", "follow-c0", "c0");
  failDraftsForCreation("draft-scoped", "c0", "create rejected");
  add("draft-scoped", "follow-c1", "c1");
  transferOutbox("draft-scoped", "thread-c1", "c1");
  expect(readOutbox("thread-c1").map((row) => row.id)).toEqual(["follow-c1"]);
  expect(readOutbox("draft-scoped")).toEqual([
    expect.objectContaining({ id: "follow-c0", status: "failed", creationCommandId: "c0" }),
  ]);
  updateDraft("draft-scoped", "follow-c0");
  updateDraft("thread-c1", "follow-c1");
});

it("atomically replaces an active row on explicit rejection without leaving a ghost active row", () => {
  const active = {
    id: "first-turn",
    text: "hello",
    files: [],
    steer: false,
    context: { comments: [], references: [], skills: [], plugins: [] },
    status: "active" as const,
  };
  upsertDraft("atomic-slot", active);
  add("atomic-slot", "next-turn");
  upsertDraft("atomic-slot", { ...active, status: "failed", reason: "rejected" });
  expect(readOutbox("atomic-slot").filter((row) => row.id === "first-turn")).toHaveLength(1);
  expect(takeDraft("atomic-slot")?.id).toBe("next-turn");
  updateDraft("atomic-slot", "next-turn");
  retryDraft("atomic-slot", "first-turn");
  expect(takeDraft("atomic-slot")?.id).toBe("first-turn");
  updateDraft("atomic-slot", "first-turn");
});

it("keeps Stop bound to the original first send across both recovery stores", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  try {
    const first = {
      id: "create",
      creationCommandId: "create",
      text: "first",
      files: [],
      steer: false,
      context: { comments: [], references: [], skills: [], plugins: [] },
      status: "unknown" as const,
    };
    savePipelinedPendingDraft("new-stop", "r1", first);
    savePipelinedPendingDraft("new-stop", "r2", { ...first, id: "follow" });
    expect(markPipelinedStop("new-stop", "create", "r2")).toBe(false);
    expect(markPipelinedStop("new-stop", "create", "r1")).toBe(true);
    transferPipelinedPendingDrafts("new-stop", "thread-stop", "create");
    expect(nextUnknownDraftRequestId("thread-stop")).toBe("r1");
    expect(recoverPendingDraft("thread-stop", "r1")?.stopOnAcceptance).toBe(true);
    expect(recoverPendingDraft("thread-stop", "r2")?.stopOnAcceptance).toBeUndefined();
    savePendingDraft("pending-stop", "r1", { ...first, stopOnAcceptance: true });
    expect(recoverPendingDraft("pending-stop", "r1")?.stopOnAcceptance).toBe(true);
  } finally {
    updateDraft("thread-stop", "create");
    updateDraft("thread-stop", "follow");
    updateDraft("pending-stop", "create");
    forgetPendingDraft("pending-stop");
    vi.unstubAllGlobals();
  }
});

it("persists, transfers, and recovers pipelined unknown drafts across reload and allows queued status without blocking takeDraft", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
  try {
    const follow = {
      id: "pipe-2",
      text: "pipelined follow-up",
      files: [],
      steer: false,
      creationCommandId: "create-1",
      context: { comments: [], references: [], skills: [], plugins: [] },
      status: "unknown" as const,
      requestId: "req-pipe-2",
    };
    expect(savePipelinedPendingDraft("pipe-draft", "req-pipe-2", follow)).toBe(true);
    transferPipelinedPendingDrafts("pipe-draft", "pipe-thread", "create-1");
    expect(nextUnknownDraftRequestId("pipe-draft")).toBeNull();
    expect(nextUnknownDraftRequestId("pipe-thread")).toBe("req-pipe-2");
    const recovered = recoverPendingDraft("pipe-thread", "req-pipe-2");
    expect(recovered).toMatchObject({
      id: "pipe-2",
      text: "pipelined follow-up",
      status: "unknown",
      requestId: "req-pipe-2",
    });
    forgetPendingDraft("pipe-thread", "req-pipe-2");
    updateDraft("pipe-thread", "pipe-2");
  } finally {
    vi.unstubAllGlobals();
  }

  add("queued-slot", "q1");
  add("queued-slot", "q2");
  expect(takeDraft("queued-slot")?.id).toBe("q1");
  updateDraft("queued-slot", "q1", { status: "queued", queueItemId: "server-q1" });
  expect(takeDraft("queued-slot")?.id).toBe("q2");
  expect(popWaitingDraftById("queued-slot", "q1")).toBeUndefined();
  updateDraft("queued-slot", "q1");
  updateDraft("queued-slot", "q2");
});

it("retains pipelined follow-up recovery records without wiping them or letting a new creation absorb them", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
  try {
    const f2 = {
      id: "follow-2",
      text: "follow-up-2",
      files: [],
      steer: false,
      creationCommandId: "c0",
      context: { comments: [], references: [], skills: [], plugins: [] },
      status: "unknown" as const,
      requestId: "req-f2",
    };
    const other = {
      id: "follow-c1",
      text: "follow-up-c1",
      files: [],
      steer: false,
      creationCommandId: "c1",
      context: { comments: [], references: [], skills: [], plugins: [] },
      status: "unknown" as const,
      requestId: "req-c1",
    };
    expect(savePipelinedPendingDraft("retain-draft", "req-f2", f2)).toBe(true);
    expect(savePipelinedPendingDraft("retain-draft", "req-c1", other)).toBe(true);

    const result = retainPipelinedPendingDrafts("retain-draft", "c0");
    expect(result.ok).toBe(true);
    expect(result.retained).toHaveLength(1);
    expect(result.retained[0]).toMatchObject({
      requestId: "req-f2",
      id: "follow-2",
      text: "follow-up-2",
      creationCommandId: "c0",
    });
    expect(readRetainedPipelinedDraft("retain-draft", "req-f2")).toMatchObject({
      requestId: "req-f2",
      text: "follow-up-2",
      creationCommandId: "c0",
    });
    expect(listPipelinedPendingDrafts("retain-draft")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: "req-f2",
          text: "follow-up-2",
          creationCommandId: "c0",
        }),
      ]),
    );

    // 后续新会话 c1 的搬运只迁移 c1，不得吸收或删除已保留的 c0 追发 F2。
    transferPipelinedPendingDrafts("retain-draft", "thread-c1", "c1");
    expect(listPipelinedPendingDrafts("thread-c1").map((item) => item.requestId)).toEqual([
      "req-c1",
    ]);
    expect(listPipelinedPendingDrafts("retain-draft").map((item) => item.requestId)).toEqual([
      "req-f2",
    ]);
    expect(recoverPendingDraft("retain-draft", "req-f2")).toMatchObject({
      requestId: "req-f2",
      text: "follow-up-2",
      creationCommandId: "c0",
    });
    updateDraft("retain-draft", "follow-2");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([0, 1])("rehydrates only the stopped request across transfer, seed %i", (seed) => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  const from = "draft-" + seed;
  const to = "thread-" + seed;
  let key = from;
  try {
    for (const id of ["A", "B"]) {
      add(key, id, "create");
      const row = takeDraft(key)!;
      savePipelinedPendingDraft(key, "request-" + id, row);
      updateDraft(key, id);
    }
    const trace = seed
      ? (["transfer", "stop", "reload"] as const)
      : (["stop", "transfer", "reload"] as const);
    for (const event of trace) {
      switch (event) {
        case "stop":
          markPendingDraftStopOnAcceptance(key, "stale");
          expect(listPipelinedPendingDrafts(key).some((row) => row.stopOnAcceptance)).toBe(false);
          markPendingDraftStopOnAcceptance(key, "request-A");
          break;
        case "transfer":
          transferPipelinedPendingDrafts(from, to, "create");
          key = to;
          break;
        case "reload":
          expect(recoverPendingDraft(key, "request-A")?.stopOnAcceptance).toBe(true);
          expect(recoverPendingDraft(key, "request-B")?.stopOnAcceptance).toBeUndefined();
          expect(readOutbox(key).map((row) => row.text)).toEqual(["A", "B"]);
          expect(takeDraft(key)).toBeUndefined();
          break;
        default:
          event satisfies never;
      }
    }
  } finally {
    for (const id of ["A", "B"]) {
      updateDraft(key, id);
      forgetPendingDraft(key, "request-" + id);
    }
    vi.unstubAllGlobals();
  }
});
