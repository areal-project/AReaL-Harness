import { afterEach, expect, it, vi } from "vite-plus/test";
import { recoveredComposerOutcome } from "./recoveredComposerOutcome.js";

const key = "draft";
const requestId = "original";
const threadId = "thread";
const operation = { requestId, method: "areal/turn/start", target: { kind: "thread", threadId } };
const receipt = { status: "completed", accepted: true, operation };
const project = { outcomes: { [requestId]: receipt } };

function storedOperation(raw: string | null) {
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => (name === `${key}:pending-operation` ? raw : null),
  });
}

afterEach(() => vi.unstubAllGlobals());

it("uses the recorded operation to distinguish two commands on the same thread", () => {
  storedOperation(JSON.stringify({ ...operation, method: "areal/thread/configure" }));
  expect(recoveredComposerOutcome(key, project, requestId, threadId)).toBeUndefined();
  storedOperation(JSON.stringify(operation));
  expect(recoveredComposerOutcome(key, project, requestId, threadId)).toBe(receipt);
});

it.each([null, "{"])("uses the projected operation when the stored operation is %s", (raw) => {
  storedOperation(raw);
  expect(recoveredComposerOutcome(key, project, requestId, threadId)).toBe(receipt);
  expect(recoveredComposerOutcome(key, project, requestId, "other-thread")).toBeUndefined();
  expect(recoveredComposerOutcome(key, project, "other-request", threadId)).toBeUndefined();
});
