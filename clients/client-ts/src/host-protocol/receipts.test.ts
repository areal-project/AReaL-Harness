import {
  HOST_PROTOCOL_SCHEMA_SHA256, LOCAL_MAX_FRAME_BYTES, declaredReceiptCommandIds, isTaskCreateSummary,
  remoteMethodLane, validateAdmissionReceipt, validateDesktopCommandReceipt, validateNativeMutationReceipt, type HostReceiptError,
} from "../../generated/host-protocol.ts";

const eq = (a: unknown, b: unknown) => { if (!Object.is(a, b)) throw Error(`expected ${String(b)}, got ${String(a)}`); };
const rejects = (run: () => unknown, id?: string, code?: string) => {
  let err: HostReceiptError | null = null;
  try { run(); } catch (e) { err = e as HostReceiptError; }
  if (!err) throw Error("expected receipt validator to reject adversarial payload");
  eq(err.submissionUnknown, true); eq(err.outcome?.kind, "unconfirmed"); eq(err.recovery?.kind, "queryOriginal");
  if (id !== undefined) eq(err.commandId, id);
  if (code !== undefined) eq(err.code, code);
};

const cmdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", otherId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const taskParams = { command: "manage", request: { operation: "taskCreate", requestId: cmdId } };
const genParams = { command: "projectless", request: { operation: "directory", requestId: cmdId } };
const realTask = { id: "task-real-101", revision: 0, objective: "Nightly check", mode: "scheduled", paused: false, cancelled: false, runs: [] };

eq(LOCAL_MAX_FRAME_BYTES, 1048576); eq(HOST_PROTOCOL_SCHEMA_SHA256.length, 64);
eq(remoteMethodLane("session.send"), "mutation"); eq(remoteMethodLane("host.describe"), "query");
eq(remoteMethodLane("command.read"), "control"); eq(remoteMethodLane("nonexistent.method"), undefined);
const ids = declaredReceiptCommandIds({ commandId: cmdId }, { requestId: otherId, commandId: null });
eq(ids.length, 3); eq(ids[0], cmdId); eq(ids[1], null); eq(ids[2], otherId);

eq(isTaskCreateSummary(realTask), true);
eq(validateDesktopCommandReceipt<{ id: string }>(realTask, cmdId, "desktop.command", taskParams).receipt.id, "task-real-101");
eq(validateDesktopCommandReceipt<{ id: string }>({ receipt: realTask }, cmdId, "desktop.command", taskParams).receipt.id, "task-real-101");
for (const bad of [{ requestId: cmdId }, { commandId: cmdId }, { id: "only-id" }, { ...realTask, requestId: otherId }, { ...realTask, commandId: otherId }, { ...realTask, submissionUnknown: true }, { ...realTask, accepted: false }, {}, null, Object.create(realTask)])
  rejects(() => validateDesktopCommandReceipt(bad, cmdId, "desktop.command", taskParams), cmdId, "RECEIPT_RESULT_INVALID");

eq(validateDesktopCommandReceipt({ requestId: cmdId, accepted: true }, cmdId, "desktop.command", genParams).submissionUnknown, false);
eq(validateDesktopCommandReceipt({ commandId: cmdId, receipt: { ok: true } }, cmdId, "desktop.command", genParams).submissionUnknown, false);
for (const bad of [{ requestId: cmdId }, { commandId: cmdId }, { requestId: cmdId, commandId: cmdId }, { requestId: cmdId, receipt: {} }, { requestId: cmdId, receipt: { requestId: cmdId } }, { requestId: cmdId, receipt: null }, { requestId: cmdId, commandId: otherId, accepted: true }, { commandId: cmdId, receipt: { requestId: otherId, ok: true } }, { accepted: true }, {}, null])
  rejects(() => validateDesktopCommandReceipt(bad, cmdId, "desktop.command", genParams), cmdId, "RECEIPT_RESULT_INVALID");

eq(validateAdmissionReceipt({ threadId: "t1", requestId: cmdId }, { requestId: cmdId, threadId: "t1" }).threadId, "t1");
eq(validateAdmissionReceipt({ thread: { id: "t1" }, requestId: cmdId }, { requestId: cmdId, threadId: "t1" }).thread?.id, "t1");
for (const bad of [{ requestId: cmdId }, {}, null, { threadId: "t1", thread: { id: "t2" }, requestId: cmdId }, { threadId: "t1", requestId: cmdId, commandId: otherId }, { threadId: "t1", requestId: otherId }, { threadId: "t2", requestId: cmdId }, { threadId: "t1", requestId: cmdId, accepted: false }, { threadId: "t1", requestId: cmdId, queueRevision: -1 }])
  rejects(() => validateAdmissionReceipt(bad, { requestId: cmdId, threadId: "t1" }), cmdId, "ADMISSION_RESULT_INVALID");

const okNative = { commandId: cmdId, method: "plugins.importArchive", submissionUnknown: false, admissionState: "accepted", receipt: { id: "p1" } };
eq(validateNativeMutationReceipt(okNative, { commandId: cmdId, method: "plugins.importArchive" }).commandId, cmdId);
for (const bad of [{ ...okNative, submissionUnknown: true }, { ...okNative, commandId: otherId }, { ...okNative, method: "other" }, { ...okNative, receipt: {} }, { ...okNative, receipt: { requestId: cmdId } }, { ...okNative, receipt: { requestId: otherId, id: "p1" } }, {}])
  rejects(() => validateNativeMutationReceipt(bad, { commandId: cmdId, method: "plugins.importArchive" }), cmdId, "RECEIPT_RESULT_INVALID");
