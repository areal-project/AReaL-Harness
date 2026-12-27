import { HOST_PROTOCOL_SCHEMA_SHA256, LOCAL_MAX_FRAME_BYTES, declaredReceiptCommandIds, isTaskCreateSummary, remoteMethodLane, validateAdmissionReceipt, validateDesktopCommandReceipt, validateNativeMutationReceipt, validateSideCreateReceipt, type HostReceiptError } from "../../generated/host-protocol.ts";
const eq = (a: unknown, b: unknown) => { if (!Object.is(a, b)) throw Error(`expected ${String(b)}, got ${String(a)}`); };
const rej = (run: () => unknown, id?: string, code?: string) => {
  let err: HostReceiptError | null = null;
  try { run(); } catch (e) { err = e as HostReceiptError; }
  if (!err) throw Error("expected receipt validator to reject adversarial payload");
  eq(err.submissionUnknown, true); eq(err.outcome?.kind, "unconfirmed"); eq(err.recovery?.kind, "queryOriginal");
  if (id !== undefined) eq(err.commandId, id); if (code !== undefined) eq(err.code, code);
};
const cmdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", otherId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const taskP = { command: "manage", request: { operation: "taskCreate", requestId: cmdId } }, genP = { command: "projectless", request: { operation: "directory", requestId: cmdId } };
const realTask = { id: "task-real-101", revision: 0, objective: "Nightly check", mode: "scheduled", paused: false, cancelled: false, runs: [] };
const negs = [{ submissionUnknown: true }, { accepted: false }, { admissionState: "unknown" }, { admissionState: "rejected" }];
eq(LOCAL_MAX_FRAME_BYTES, 1048576); eq(HOST_PROTOCOL_SCHEMA_SHA256.length, 64); eq(isTaskCreateSummary(realTask), true);
eq(remoteMethodLane("session.send"), "mutation"); eq(remoteMethodLane("host.describe"), "query"); eq(remoteMethodLane("command.read"), "control"); eq(remoteMethodLane("nonexistent.method"), undefined);
const ids = declaredReceiptCommandIds({ commandId: cmdId }, { requestId: otherId, commandId: null }); eq(ids.length, 3); eq(ids[0], cmdId); eq(ids[1], null); eq(ids[2], otherId);
eq(validateDesktopCommandReceipt<{ id: string }>(realTask, cmdId, "desktop.command", taskP).receipt.id, "task-real-101"); eq(validateDesktopCommandReceipt<{ id: string }>({ receipt: realTask }, cmdId, "desktop.command", taskP).receipt.id, "task-real-101");
for (const b of [{ requestId: cmdId }, { commandId: cmdId }, { id: "only-id" }, { ...realTask, requestId: otherId }, { ...realTask, commandId: otherId }, ...negs.flatMap((f) => [{ ...realTask, ...f }, { receipt: { ...realTask, ...f } }, { requestId: cmdId, ...f, receipt: realTask }]), {}, null, Object.create(realTask)]) rej(() => validateDesktopCommandReceipt(b, cmdId, "desktop.command", taskP), cmdId, "RECEIPT_RESULT_INVALID");
eq(validateDesktopCommandReceipt({ requestId: cmdId, accepted: true }, cmdId, "desktop.command", genP).submissionUnknown, false); eq(validateDesktopCommandReceipt({ commandId: cmdId, receipt: { ok: true } }, cmdId, "desktop.command", genP).submissionUnknown, false);
for (const b of [{ requestId: cmdId }, { commandId: cmdId }, { requestId: cmdId, commandId: cmdId }, { requestId: cmdId, submissionUnknown: false }, { requestId: cmdId, admissionState: "accepted" }, { requestId: cmdId, receipt: {} }, { requestId: cmdId, receipt: { requestId: cmdId } }, { requestId: cmdId, receipt: { submissionUnknown: false } }, { requestId: cmdId, receipt: { admissionState: "accepted" } }, { requestId: cmdId, receipt: null }, ...negs.flatMap((f) => [{ requestId: cmdId, ...f, ok: true }, { requestId: cmdId, receipt: f }, { requestId: cmdId, receipt: { ...f, ok: true } }]), { requestId: cmdId, commandId: otherId, accepted: true }, { commandId: cmdId, receipt: { requestId: otherId, ok: true } }, { accepted: true }, {}, null]) rej(() => validateDesktopCommandReceipt(b, cmdId, "desktop.command", genP), cmdId, "RECEIPT_RESULT_INVALID");
eq(validateAdmissionReceipt({ threadId: "t1", turnId: "u1", turn: { id: "u1" }, requestId: cmdId }, { requestId: cmdId, threadId: "t1" }).turnId, "u1"); eq(validateAdmissionReceipt({ thread: { id: "t1" }, requestId: cmdId }, { requestId: cmdId, threadId: "t1" }).thread?.id, "t1");
for (const b of [{ requestId: cmdId }, {}, null, { threadId: "t1", thread: { id: "t2" }, requestId: cmdId }, { threadId: "t1", turnId: "u1", turn: { id: "u2" }, requestId: cmdId }, { threadId: "t1", requestId: cmdId, commandId: otherId }, { threadId: "t1", requestId: otherId }, { threadId: "t2", requestId: cmdId }, { threadId: "t1", requestId: cmdId, accepted: false }, { threadId: "t1", requestId: cmdId, admissionState: "unknown" }, { threadId: "t1", requestId: cmdId, queueRevision: -1 }]) rej(() => validateAdmissionReceipt(b, { requestId: cmdId, threadId: "t1" }), cmdId, "ADMISSION_RESULT_INVALID");
const okNoRec = { commandId: cmdId, method: "plugins.importArchive", submissionUnknown: false, admissionState: "accepted" }, okNative = { ...okNoRec, receipt: { id: "p1" } };
eq(validateNativeMutationReceipt(okNoRec, { commandId: cmdId, method: "plugins.importArchive" }).commandId, cmdId); eq(validateNativeMutationReceipt(okNative, { commandId: cmdId, method: "plugins.importArchive" }).commandId, cmdId);
for (const b of [{ ...okNoRec, requestId: otherId }, { ...okNoRec, requestId: null }, { ...okNative, submissionUnknown: true }, { ...okNative, commandId: otherId }, { ...okNative, method: "other" }, { ...okNative, receipt: {} }, { ...okNative, receipt: { requestId: cmdId } }, { ...okNative, receipt: { submissionUnknown: false } }, { ...okNative, receipt: { submissionUnknown: true, id: "p1" } }, { ...okNative, receipt: { requestId: otherId, id: "p1" } }, {}]) rej(() => validateNativeMutationReceipt(b, { commandId: cmdId, method: "plugins.importArchive" }), cmdId, "RECEIPT_RESULT_INVALID");

const side = { requestId: cmdId, threadId: "child" };
const expected = { requestId: cmdId, projectId: "project", expectedGeneration: "host", connectionId: "socket", watch: true as const, serviceGeneration: "service" };
const watch = { connectionId: "socket", gatewayGeneration: "host", subscriptionId: "sub", sequence: 0, projectId: "project", serviceGeneration: "service", threadId: "child", view: "conversation", snapshot: {} };
const watchError = { code: "MAX_WATCHED" };
eq(validateSideCreateReceipt(side, { requestId: cmdId }).threadId, "child");
eq(validateSideCreateReceipt({ ...side, turnId: "first", watch }, expected).watch?.subscriptionId, "sub");
for (const code of ["MAX_WATCHED", "SUPERSEDED", "STALE_GENERATION", "READ_FAILED"])
  eq(validateSideCreateReceipt({ ...side, watchError: { code } }, expected).watchError?.code, code);
for (const bad of [null, {}, side, Object.create(side), { ...side, watch, watchError },
  { ...side, watch, requestId: otherId }, { ...side, watch, threadId: "" }, { ...side, watch, turnId: null },
  { ...side, watch, accepted: false }, { ...side, watchError: { code: "unknown" } },
  { ...side, watchError: { ...watchError, extra: 1 } }, { ...side, watch: null },
  ...[{ sequence: -1 }, { snapshot: [] }, { threadId: "other" }, { serviceGeneration: "host" },
    { gatewayGeneration: "service" }, { connectionId: "old" }, { projectId: "other" }, { subscriptionId: "" },
    { view: "other" }, { access: {} }, { sessionCapabilities: {} }, { extra: true }].map((patch) => ({ ...side, watch: { ...watch, ...patch } }))])
  rej(() => validateSideCreateReceipt(bad, expected), cmdId, "RECEIPT_RESULT_INVALID");
rej(() => validateSideCreateReceipt({ ...side, watch }, { requestId: cmdId }), cmdId);
rej(() => validateSideCreateReceipt({ ...side, requestId: "bad" }, { requestId: "bad" }), "bad");
