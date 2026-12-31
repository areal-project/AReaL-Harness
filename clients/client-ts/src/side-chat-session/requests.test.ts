import { beginSideSubmit, onCreateResolved } from "./side-chat-session.ts";
import {
  SIDE_CREATE,
  normalizeReconcileTurnStartOutcome,
  pendingFor,
  recoverSideRequest,
  resolveExecutableCreate,
  sideRequests,
  type PendingSideRequest,
} from "./requests.ts";
import { SessionProjection } from "../session/projection.ts";
import { sendReceipt } from "../session/receipts.ts";

function equal(a: unknown, b: unknown) {
  if (!Object.is(a, b)) throw Error("Expected " + JSON.stringify(b) + ", got " + JSON.stringify(a));
}
const owner = { projectId: "p", parentThreadId: "main" };
const input = { owner, requestId: "original", now: 42, prompt: "once" };
const start = beginSideSubmit([], input);
if (!start.accepted) throw Error("Missing initial create");
equal(start.effects.length, 1);
const lost = onCreateResolved(start.state, owner, input.requestId, {
  kind: "unknown",
  error: "disconnected",
});
equal(lost.state[0].status, "unknown");
equal(lost.effects.length, 0);
equal(beginSideSubmit(lost.state, { ...input, requestId: "new" }).accepted, false);
const entry: PendingSideRequest = {
  requestId: input.requestId,
  method: "areal/side/create",
  sourceThreadId: "main",
  key: SIDE_CREATE,
  draftTargetKey: "",
  draftRevision: 7,
  createdAt: 42,
};
const requests = sideRequests();
requests("p", "main").set(SIDE_CREATE, entry);
equal(pendingFor(requests("other", "main"), "").primary, null);
equal(pendingFor(requests("p", "other"), "").primary, null);
equal(pendingFor(requests("p", "main"), "").primary, entry);
const recovered = { confirmed: true, requestId: "original", threadId: "child" };
for (const r of [
  { ...recovered, confirmed: false },
  { ...recovered, requestId: "new" },
  { ...recovered, sourceThreadId: "other" },
  { ...recovered, commandId: "new" },
  { confirmed: true, requestId: "original" },
])
  equal(recoverSideRequest(entry, r), "unknown");
equal(recoverSideRequest(entry, recovered), "accepted");
equal(
  resolveExecutableCreate(owner, lost.state[0], { ...recovered, threadId: "pending:bad" }),
  undefined,
);
const next = resolveExecutableCreate(owner, lost.state[0], recovered);
if (next?.kind !== "watching") throw Error("side.recover did not select the original child");
equal(next.childId, "child");
const follow = { ...entry, threadId: "child", method: "areal/turn/start" } as const;
for (const outcome of [
  { status: "pending" },
  { status: "unknown" },
  { threadId: "other", accepted: true },
  { requestId: "other", accepted: true },
  { method: "side.close", accepted: true },
]) {
  const r = normalizeReconcileTurnStartOutcome(
    { outcomes: { original: outcome } },
    "original",
    "child",
  );
  equal(recoverSideRequest(follow, r), "unknown");
}
equal(
  recoverSideRequest(
    follow,
    normalizeReconcileTurnStartOutcome(
      { outcomes: { original: { accepted: true, threadId: "child" } } },
      "original",
      "child",
    ),
  ),
  "accepted",
);

const session = new SessionProjection();
session.beginSubmission("original", "p", "child", 7);
equal(session.onTransportLost("disconnect"), "[]");
equal(session.pendingUnknownCount, 1);
const [query] = JSON.parse(session.onConnected());
equal(query.effect.kind, "checkCommandReceipt");
equal(query.effect.requestId, "original");
const receipt = {
  method: "session.send",
  commandId: "original",
  submissionUnknown: false,
  admissionState: "accepted",
  threadId: "child",
  turnId: "t",
};
for (const value of [
  { ...receipt, submissionUnknown: true },
  { ...receipt, threadId: "other" },
  { ...receipt, commandId: "new" },
]) {
  const answer = sendReceipt("p", "child", "original", value);
  equal(answer.outcome, "stillUnknown");
  equal(session.settleSubmissionReceipt("original", JSON.stringify(answer), 7), "[]");
  equal(session.pendingUnknownCount, 1);
}
const accepted = sendReceipt("p", "child", "original", receipt);
equal(session.settleSubmissionReceipt("original", JSON.stringify(accepted), 8), "[]");
equal(session.pendingUnknownCount, 0);
equal(session.onConnected(), "[]");
