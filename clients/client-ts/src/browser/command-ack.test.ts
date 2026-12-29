import { browserCommandOutcome, type BrowserCommandExpectation } from "./command-ack.ts";

const target = { projectId: "p", threadId: "t", serviceGeneration: "g" };
const page = { target, sessionId: "session", pageId: "p1", providerGeneration: "provider" };
const fence = { page, pageGeneration: 2, documentGeneration: 4, controlEpoch: 7 };
const current = { fence, owner: "agent", revision: 5, phase: "ready", cleanupConfirmed: false } as const;
const take = {
  target, commandId: "id", method: "browser.control.take", expectedFence: fence,
  expectedRevision: 5, expectedOwner: "human", wasControlChange: true,
} as const;
const state = { ...current, owner: "human", revision: 6, fence: { ...fence, controlEpoch: 8 } } as const;
const success = { commandId: "id", admissionState: "accepted", submissionUnknown: false, state } as const;
const navigate = { target, commandId: "id", method: "browser.page.command", op: "navigate", expectedFence: fence };
const select = { ...navigate, op: "selectPage", wasTabChange: true, expectedPageIdArg: "p2" };
const tab = { ...page, pageId: "p2" };
const selected = { ...success, method: select.method, op: select.op, pages: [tab],
  state: { ...current, fence: { ...fence, page: tab } } };

type Result = Parameters<typeof browserCommandOutcome>[1];
for (const path of ["direct", "recovery"] as const) {
  function check(label: string, pending: BrowserCommandExpectation, ack: Result,
    expected: ReturnType<typeof browserCommandOutcome>, live: Result["state"] = current) {
    const result = browserCommandOutcome(pending, ack, live, path);
    if (result !== expected) throw Error([path, label, result, "expected", expected].join(" "));
  }
  check("take", take, success, "accepted");
  check("already observed", take, success, "accepted", state);
  check("newer epoch", take, success, "invalid", { ...state, fence: { ...fence, controlEpoch: 9 } });
  check("newer revision", take, success, "invalid", { ...state, revision: 7 });
  check("wrong id", take, { ...success, commandId: "other" }, "invalid");
  check("wrong owner", take, { ...success, state: { ...state, owner: "agent" } }, "invalid");
  check("not advanced", take, { ...success, state: { ...state, fence } }, "invalid");
  check("invalid revision", take, { ...success, state: { ...state, revision: NaN } }, "invalid");
  check("old document", take, { ...success, state: { ...state, fence: { ...state.fence, documentGeneration: 3 } } }, "invalid");
  check("unready open", { target, commandId: "id", method: "browser.session.open" },
    { ...success, state: { ...state, phase: "draining" } }, "invalid");
  check("wrong operation", navigate, selected, "invalid");
  check("optional inner echo", navigate, { ...success, state: current }, path === "direct" ? "invalid" : "accepted");
  check("select page", select, selected, "accepted");
  check("wrong selection", { ...select, expectedPageIdArg: "p3" }, selected, "invalid");
  check("missing selected page", select, { ...selected, pages: [page] }, "invalid");
  check("foreign tab", select, { ...selected, pages: [tab, { ...page, sessionId: "other" }] }, "invalid");
  const close = { ...navigate, method: "browser.close", op: undefined };
  check("unconfirmed close", close, success, "invalid");
  const lost = { commandId: "id", admissionState: "unknown", submissionUnknown: true,
    error: { code: "PROVIDER_LOST", message: "lost" } } as const;
  check("failed close", close, lost, "unknown");
  check("failed takeover", take, lost, "dead");
  check("live page", navigate, { ...lost, admissionState: "rejected", submissionUnknown: false,
    error: { ...lost.error, code: "FORBIDDEN" } }, "rejected");
}
