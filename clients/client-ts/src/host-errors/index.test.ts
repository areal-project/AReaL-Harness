import {
  errorCode, hostRpcError, isNotDispatchedError, isPlainRecord,
  preDispatchError, receiptErrorCode, safeDiagnostic, settledReceiptError, sentPhase, transportError,
} from "../index.ts";

function check(ok: boolean, label: string) {
  if (!ok) throw Error(label);
}

const refused = preDispatchError("invalid request");
check(isNotDispatchedError(refused) && !receiptErrorCode(refused), "local refusal");
check(!isNotDispatchedError({ notDispatched: 1 }), "strict dispatch marker");
check(sentPhase("side.create", { requestId: "a" }) === "sent", "native write");
check(sentPhase("session.send", {}, "a") === "sent", "gateway write");
for (const method of ["native.receipt", "host.operation", "command.read", "side.recover"])
  check(sentPhase(method, { commandId: "a", requestId: "a" }) === "read", method);
for (const code of ["HOST_REQUEST_TIMEOUT", "HOST_CONNECTION_CLOSED"] as const) {
  const sent = transportError(code, "lost", "sent");
  check(!isNotDispatchedError(sent) && !settledReceiptError(sent, "a"), code);
  check(receiptErrorCode(sent) === "SUBMISSION_UNKNOWN" && !("code" in sent), "lost mutation");
  check(errorCode(sent) === (code === "HOST_REQUEST_TIMEOUT" ? "TIMEOUT" : "DISCONNECTED"), code);
  check(!receiptErrorCode(transportError(code, "lost", "read")), "read failure");
}
for (const code of [
  "FORBIDDEN", "CONFLICT", "REVISION_CONFLICT", "TARGET_CHANGED", "RESOURCE_UNAVAILABLE",
  "COMMAND_FAILED", "INVALID_PARAMS", "NOT_FOUND", "PROFILE_NOT_SUPPORTED", "UNSUPPORTED_PROFILE",
  "INPUT_LIMIT_EXCEEDED", "PROVIDER_CREDENTIAL_REQUIRED", "MODEL_CREDENTIAL_UNAVAILABLE",
  "CREDENTIAL_UNAVAILABLE", "VALIDATION_ERROR", "LIMIT_EXCEEDED", "INVALID_STATE",
]) {
  const error = hostRpcError("write", { code, commandId: "a" });
  check(settledReceiptError(error, "a") && !settledReceiptError(error, "b"), code);
  check(!settledReceiptError({ ...error, submissionUnknown: true }, "a"), "unknown wins");
}
for (const value of [null, undefined, 42, [], { error: { code: 1 } }]) {
  check(!errorCode(value) && !settledReceiptError(value, "a"), "malformed");
  check(hostRpcError("read", value).code === "RPC_ERROR", "invalid envelope");
}
const nested = { error: { clientCode: "DISCONNECTED", message: "lost", submissionUnknown: true } };
check(errorCode(nested) === "DISCONNECTED", "nested fields");
check(receiptErrorCode(nested) === "SUBMISSION_UNKNOWN", "nested unknown");
for (const kind of ["admitted", "unconfirmed"]) {
  check(errorCode({ error: { outcome: { kind } } }) === "SUBMISSION_UNKNOWN", kind);
}
check(!receiptErrorCode({ outcome: { kind: "rejected" } }), "settled");
check(isPlainRecord(Object.create(null)) && !isPlainRecord(new Error()), "plain record");
const limit = hostRpcError("read", {
  code: "LIMIT_EXCEEDED", coreError: { data: { reason: "TOO_LARGE" } }, message: "Response too large",
});
check(limit.reason === "TOO_LARGE" && limit.rpcMessage === "Response too large", "public reason");
check(!hostRpcError("read", { code: "bad code", message: "private" }).rpcMessage, "drop raw");
check(!safeDiagnostic("token=private") && safeDiagnostic("public") === "public", "redaction");
