import { transportError } from "../host-errors/transport.ts";
import {
  activeDraftStop, specificStopTarget, composerReceipt, isConfirmedDefiniteRejection,
  nextDraft, nextUnknownRequest, pendingDraftStop, recoveredComposerOutcome,
  retryFailedDraft, unprojectedStopTarget, recoverableSendId, type OutgoingDraft,
} from "./index.ts";

function test(name: string, run: () => void) {
  try { run(); } catch (cause) { throw Error(name, { cause }); }
}
function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) throw Error("unexpected value: " + String(actual));
}

const a: OutgoingDraft = {
  id: "draft", text: "", context: {}, files: [], requestId: "A", steer: false, status: "active",
};
const b = { ...a, requestId: "B" };

test("Stop marks only the active command and its durable record before acceptance", () => {
  equal(activeDraftStop([a], "B", a.id), undefined);
  equal(pendingDraftStop(a, "B"), false);
  equal(pendingDraftStop(b, "B"), true);
  const rows = activeDraftStop([a, b], "B", a.id);
  equal(rows?.[0], a);
  equal(rows?.[1].stopOnAcceptance, true);
  equal(!!activeDraftStop([{ ...b, requestId: undefined }], "B", a.id), true);
  equal(activeDraftStop([{ ...b, steer: true }], "B"), undefined);
});

test("a recovered A never takes Stop or Esc from an unaccepted send B", () => {
  equal(unprojectedStopTarget([], {}, "A"), undefined);
  equal(unprojectedStopTarget([], { accepted: true, turnId: "B" }, "A"), "B");
  equal(unprojectedStopTarget([], undefined, "A"), "A");
  const turns = [{ id: "A", status: "completed" }, { id: "B", status: "inProgress" }];
  equal(specificStopTarget(turns, "A"), undefined);
  equal(specificStopTarget(turns.slice(1), "A")?.turnId, "A");
});

test("UNKNOWN blocks FIFO and retry while live commands are excluded from recovery", () => {
  const unknown = { ...a, status: "unknown" } as const;
  const waiting = { ...b, status: "waiting" } as const;
  equal(nextDraft([unknown, waiting]), undefined);
  equal(retryFailedDraft([unknown], a.id), undefined);
  equal(nextDraft([waiting]), waiting);
  equal(nextUnknownRequest([a], [{ requestId: "A" }, { requestId: "B" }]), "B");
  equal(nextUnknownRequest([unknown], [b]), "A");
  equal(recoverableSendId({ commandId: "A", sending: true }), null);
  equal(recoverableSendId({ commandId: "A", sending: false }), "A");
});

test("only a definite refusal settles this mutation", () => {
  const failure = (phase: "beforeSend" | "sent") => transportError("HOST_CONNECTION_CLOSED", "lost", phase);
  equal(isConfirmedDefiniteRejection(failure("beforeSend"), "A"), true);
  equal(isConfirmedDefiniteRejection(failure("sent"), "A"), false);
  const rpc = { rpcError: true, submissionUnknown: false, commandId: "A" };
  equal(isConfirmedDefiniteRejection(rpc, "A"), true);
  equal(isConfirmedDefiniteRejection(rpc, "B"), false);
  equal(isConfirmedDefiniteRejection(Object.create(rpc), "A"), false);
});

test("only a matching terminal receipt can settle a send", () => {
  const p = { commandId: "A", method: "session.send", projectId: "p", threadId: "t", revision: 2 };
  const receipt = { ...p, target: { threadId: "t", expectedConfigRevision: 2 },
    submissionUnknown: false, admissionState: "accepted" };
  equal(composerReceipt(p, receipt), "accepted");
  equal(composerReceipt({ ...p, revision: 3 }, receipt), undefined);
  equal(composerReceipt(p, { ...receipt, submissionUnknown: true }), undefined);
  const operation = { requestId: "A", method: "turn/start", target: { kind: "thread", threadId: "t" } };
  const outcome = { operation, accepted: true };
  const project = { outcomes: { A: outcome } };
  equal(recoveredComposerOutcome(null, project, "A", "t"), outcome);
  equal(recoveredComposerOutcome(null, project, "A", "other"), undefined);
  equal(recoveredComposerOutcome(JSON.stringify({ ...operation, requestId: "B" }), project, "A", "t"), undefined);
});
