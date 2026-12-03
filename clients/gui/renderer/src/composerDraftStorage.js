import { recordRendererError } from "./resilience/rendererErrorBuffer.js";

const transientPrefixes = new Set();
const transientValues = new Map();
const owns = (key, prefix) => key === prefix || key.startsWith(`${prefix}:`);
const transient = (key) => [...transientPrefixes].some((prefix) => owns(key, prefix));
const pending = new Map();
let timer;

export function flushComposerDrafts() {
  clearTimeout(timer);
  timer = undefined;
  // 逐 key 容错落盘：单个超大草稿触发配额异常时保留在内存中，绝不阻断其余会话草稿刷新。
  for (const [key, value] of pending.entries()) {
    try {
      globalThis.localStorage.setItem(key, value);
      pending.delete(key);
    } catch (cause) {
      recordRendererError({
        source: "storage",
        scope: "composerDraft.flush",
        cause,
      });
    }
  }
}

// 刷新、隐藏和失焦前落盘；普通输入先更新内存，合并短时间内的同步存储工作。
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushComposerDrafts);
  window.addEventListener("beforeunload", flushComposerDrafts);
  window.addEventListener("blur", flushComposerDrafts, true);
  window.addEventListener("visibilitychange", flushComposerDrafts);
}

export const composerDraftStorage = {
  getItem(key) {
    if (transient(key)) return transientValues.get(key) ?? null;
    if (pending.has(key)) return pending.get(key) ?? null;
    try {
      return globalThis.localStorage.getItem(key);
    } catch (cause) {
      recordRendererError({
        source: "storage",
        scope: "composerDraft.get",
        cause,
      });
      return null;
    }
  },
  scheduleItem(key, value) {
    if (transient(key)) {
      transientValues.set(key, String(value));
      return;
    }
    pending.set(key, String(value));
    // 不随每次按键延后，持续输入也有有界的落盘窗口。
    timer ??= setTimeout(flushComposerDrafts, 150);
  },
  setItem(key, value) {
    pending.delete(key);
    if (transient(key)) {
      transientValues.set(key, String(value));
      return true;
    }
    try {
      globalThis.localStorage.setItem(key, value);
      return true;
    } catch (cause) {
      // 写入失败时保留到内存缓冲，避免调用方未捕异常白屏，同时向需要强落盘的调用方返回 false。
      pending.set(key, String(value));
      recordRendererError({
        source: "storage",
        scope: "composerDraft.set",
        cause,
      });
      return false;
    }
  },
  removeItem(key) {
    pending.delete(key);
    if (transient(key)) {
      transientValues.delete(key);
      return;
    }
    try {
      globalThis.localStorage.removeItem(key);
    } catch (cause) {
      recordRendererError({
        source: "storage",
        scope: "composerDraft.remove",
        cause,
      });
    }
  },
};
export function registerTransientComposer(projectId, threadId) {
  transientPrefixes.add(`areal-gui:draft:${projectId}:${threadId}`);
  transientPrefixes.add(`areal-gui:review-comments:${projectId}:${threadId}`);
}
export function forgetTransientComposer(projectId, threadId) {
  for (const prefix of [
    `areal-gui:draft:${projectId}:${threadId}`,
    `areal-gui:review-comments:${projectId}:${threadId}`,
  ]) {
    for (const key of transientValues.keys()) if (owns(key, prefix)) transientValues.delete(key);
    for (const key of pending.keys()) if (owns(key, prefix)) pending.delete(key);
    transientPrefixes.delete(prefix);
  }
}

/** @param {{kind:"projectless"}|{kind:"project",projectId:string}|{kind:"thread",projectId:string,threadId:string}} destination */
export function stageComposerDraft(destination, text, append = false) {
  const key =
    destination.kind === "projectless"
      ? "areal-gui:draft:projectless:new"
      : `areal-gui:draft:${destination.projectId}:${destination.kind === "thread" ? destination.threadId : "new"}`;
  const previous = composerDraftStorage.getItem(key) ?? "";
  if (append ? !previous.trimEnd().endsWith(text.trimEnd()) : !previous.trim())
    composerDraftStorage.setItem(key, append && previous.trim() ? `${previous}\n${text}` : text);
  if (destination.kind === "projectless") composerDraftStorage.setItem(`${key}:intent`, "schedule");
  requestAnimationFrame(() =>
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key })),
  );
  return key;
}
