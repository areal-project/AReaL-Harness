import { expect, it } from "vite-plus/test";
import {
  enqueueDraft,
  popLastWaitingDraft,
  retryDraft,
  takeDraft,
  transferOutbox,
  updateDraft,
} from "./outbox.js";

function add(key: string, id: string) {
  enqueueDraft(key, {
    id,
    text: id,
    files: [],
    steer: id === "2",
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
