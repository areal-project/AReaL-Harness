import { recoverableSendId } from "@areal/client-ts/composer-session";
import { sending } from "../composerDraftAttachments.js";

// 持久身份在派发前写入。只有当前进程仍在等待同一请求时，才不把它当作未知回执。
const localRequests = new Map<string, string>();
export function trackLocalSend(key: string, requestId: string) {
  if (sending.has(key)) localRequests.set(key, requestId);
}
export function isLocalSend(key: string, requestId: string | null) {
  return requestId !== null && localRequests.get(key) === requestId;
}
export function unknownSendId(key: string, commandId: string | null) {
  return recoverableSendId({ commandId, sending: isLocalSend(key, commandId) });
}

const sendListeners = new Set<() => void>();
export const subscribeSending = (listener: () => void) => {
  sendListeners.add(listener);
  return () => {
    sendListeners.delete(listener);
  };
};
export const markSending = (key: string, active: boolean) => {
  if (active) sending.add(key);
  else {
    sending.delete(key);
    localRequests.delete(key);
  }
  sendListeners.forEach((listener) => listener());
  window.dispatchEvent(new Event("areal-snapshot-drain"));
};
