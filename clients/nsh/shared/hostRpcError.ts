import { hostRpcError as normalize, isSettledRejectionCode } from "../../client-ts/src/host-errors/index.ts";
export {
  isNotDispatchedError, isPlainRecord, preDispatchError, settledReceiptError, sentPhase, transportError,
  type PreDispatchRejectionError,
} from "../../client-ts/src/host-errors/index.ts";

export function hostRpcError(method: string, failure: Record<string, unknown>) {
  const error = normalize(method, failure);
  const { code, reason } = error;
  if (code !== "LIMIT_EXCEEDED") return error;
  const detail = reason && reason !== code ? " · " + reason : "";
  error.message = method + "/" + code + detail + (method === "project.models"
      ? " · Reduce the model or profile catalog and reopen the picker."
      : " · Check request size and the original receipt before retrying.");
  return error;
}

// Unix 控制桥只抛出 Host 的错误码。仅识别明确拒绝，断连和未决操作不能释锁。
const localRejections = new Set([
  "generationMismatch", "invalidRequest",
  "revisionConflict", "requestConflict", "sourceNotFound", "methodNotFound",
  "credentialInvalid", "accountChanged", "invalidRemoteSecrets", "nativeGatewayRequired",
]);

export function localSettingsError(method: string, params: Record<string, unknown>, error: unknown) {
  const code = error instanceof Error ? error.message : error;
  if (typeof code !== "string" || (!isSettledRejectionCode(code) && !localRejections.has(code))) return error;
  return hostRpcError(method, { code, commandId: params.requestId, submissionUnknown: false });
}
