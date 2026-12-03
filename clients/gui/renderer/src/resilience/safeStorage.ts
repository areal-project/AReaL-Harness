/**
 * 区分语义的本地存储封装：
 * - 显示偏好（Preference）：配额满或 JSON 损坏时安全回退默认值并记录结构化错误，不打崩界面。
 * - 提交身份（Submission Identity）：持久化失败必须返回显式失败，调用方据此阻止新派发，避免无法核对的重复或丢失操作。
 */

import { recordRendererError } from "./rendererErrorBuffer.js";

export type StorageWriteResult =
  | { ok: true }
  | { ok: false; code: "STORAGE_QUOTA_EXCEEDED" | "STORAGE_UNAVAILABLE" };

export type SubmissionIdentityReadResult<T = unknown> =
  | { status: "missing" }
  | { status: "ok"; value: T }
  | { status: "corrupt" };

function classifyStorageFailure(cause: unknown): "STORAGE_QUOTA_EXCEEDED" | "STORAGE_UNAVAILABLE" {
  if (cause && typeof cause === "object") {
    const candidate = cause as { name?: unknown; code?: unknown };
    if (
      candidate.name === "QuotaExceededError" ||
      candidate.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      candidate.code === 22 ||
      candidate.code === 1014
    ) {
      return "STORAGE_QUOTA_EXCEEDED";
    }
  }
  return "STORAGE_UNAVAILABLE";
}

function resolveStorageState():
  | { kind: "ok"; storage: Storage }
  | { kind: "absent" }
  | { kind: "error" } {
  try {
    if (typeof globalThis === "undefined") return { kind: "absent" };
    if (!("localStorage" in globalThis) || globalThis.localStorage === undefined)
      return { kind: "absent" };
    return globalThis.localStorage
      ? { kind: "ok", storage: globalThis.localStorage }
      : { kind: "error" };
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "localStorage.access",
      cause,
      errorCode: classifyStorageFailure(cause),
    });
    return { kind: "error" };
  }
}

function resolveStorage(): Storage | null {
  const state = resolveStorageState();
  return state.kind === "ok" ? state.storage : null;
}

export function safeReadString(key: string): string | null {
  const storage = resolveStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "preference.read",
      cause,
      errorCode: classifyStorageFailure(cause),
    });
    return null;
  }
}

export function safeWritePreference(key: string, value: string): StorageWriteResult {
  const storage = resolveStorage();
  if (!storage) return { ok: false, code: "STORAGE_UNAVAILABLE" };
  try {
    storage.setItem(key, value);
    return { ok: true };
  } catch (cause) {
    const code = classifyStorageFailure(cause);
    recordRendererError({
      source: "storage",
      scope: "preference.write",
      cause,
      errorCode: code,
    });
    return { ok: false, code };
  }
}

export function safeRemoveItem(key: string): boolean {
  const storage = resolveStorage();
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "storage.remove",
      cause,
      errorCode: classifyStorageFailure(cause),
    });
    return false;
  }
}

export function safeReadPreferenceJson<T>(
  key: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): T {
  const raw = safeReadString(key);
  if (raw === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (validate) return validate(parsed) ? parsed : fallback;
    return parsed as T;
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "preference.parse",
      cause,
      errorCode: "STORAGE_JSON_CORRUPT",
    });
    return fallback;
  }
}

/**
 * 持久化原请求/提交身份：失败绝不静默吞错。调用方必须在 `ok === false` 时阻断新派发。
 */
export function writeSubmissionIdentity(key: string, value: string): StorageWriteResult {
  const storage = resolveStorage();
  if (!storage) {
    recordRendererError({
      source: "storage",
      scope: "submission.write",
      errorCode: "STORAGE_UNAVAILABLE",
    });
    return { ok: false, code: "STORAGE_UNAVAILABLE" };
  }
  try {
    storage.setItem(key, value);
    return { ok: true };
  } catch (cause) {
    const code = classifyStorageFailure(cause);
    recordRendererError({
      source: "storage",
      scope: "submission.write",
      cause,
      errorCode: code,
    });
    return { ok: false, code };
  }
}

/**
 * 读取提交身份 JSON：
 * - 仅当存储键明确不存在（`getItem(key) === null`）时返回 `missing`；
 * - 存储不可读、JSON 语法损坏、存储字面量 `null` 或校验不通过一律返回 `corrupt`（保留原记录，冻结新写入）。
 */
export function readSubmissionIdentityJson<T = unknown>(
  key: string,
  validate?: (value: unknown) => value is T,
): SubmissionIdentityReadResult<T> {
  const state = resolveStorageState();
  if (state.kind === "absent") return { status: "missing" };
  if (state.kind === "error") return { status: "corrupt" };
  let raw: string | null;
  try {
    raw = state.storage.getItem(key);
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "submission.read",
      cause,
      errorCode: classifyStorageFailure(cause),
    });
    return { status: "corrupt" };
  }
  if (raw === null) return { status: "missing" };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || (validate && !validate(parsed))) {
      recordRendererError({
        source: "storage",
        scope: "submission.validate",
        errorCode: "SUBMISSION_IDENTITY_INVALID",
      });
      return { status: "corrupt" };
    }
    return { status: "ok", value: parsed as T };
  } catch (cause) {
    recordRendererError({
      source: "storage",
      scope: "submission.parse",
      cause,
      errorCode: "SUBMISSION_IDENTITY_CORRUPT",
    });
    return { status: "corrupt" };
  }
}
