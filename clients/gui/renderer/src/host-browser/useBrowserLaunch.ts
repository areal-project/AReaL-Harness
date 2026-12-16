import { useLayoutEffect, useRef, useState } from "react";
import type { BrowserWorkspaceRequest } from "../app-shell/useBrowserWorkspace.js";
import type { Data } from "../services.js";

export type AddressDraft = {
  value?: string;
  focused?: boolean;
  selection?: [number, number];
};

type Intent = {
  address: AddressDraft;
  queuedUrl?: { url: string; value?: string };
  controller: AbortController;
  projectId: string;
  threadId: string;
  targetUrl?: string;
  kind: "create" | "resume";
  retrying?: boolean;
  priorPageIds?: Set<string>;
};

function settledPage(intent: Intent | null, value: Data): string | undefined {
  const pageId = value.workspace?.selectedPageId;
  if (intent?.kind === "create" && (!intent.priorPageIds || intent.priorPageIds.has(pageId)))
    return undefined;
  return pageId;
}

function queuedAddress(intent: Intent) {
  return intent.queuedUrl?.url;
}

export function useBrowserLaunch(
  projectId: string,
  threadId: string,
  generation: string,
  awaiting: boolean,
  request: (input: BrowserWorkspaceRequest) => Promise<Data>,
  select: (pageId: string) => void,
) {
  const pending = useRef<Intent | null>(null);
  const opening = useRef<Intent | null>(null);
  const inFlightPromise = useRef<Promise<void> | null>(null);
  const lastIntent = useRef<Intent | null>(null);
  const handoff = useRef<{ intent: Intent; pageId: string } | null>(null);
  const ownerRef = useRef({ projectId, threadId, awaiting, select, request });
  ownerRef.current = { projectId, threadId, awaiting, select, request };
  const [sequence, setSequence] = useState(0);
  function clear() {
    lastIntent.current?.controller.abort();
    if (lastIntent.current) lastIntent.current.queuedUrl = undefined;
    handoff.current = null;
    pending.current = null;
    opening.current = null;
    inFlightPromise.current = null;
  }
  useLayoutEffect(() => {
    if (!awaiting) clear();
  }, [awaiting]);
  useLayoutEffect(() => {
    clear();
    lastIntent.current = null;
    return clear;
  }, [projectId, threadId]);
  // 同一 (projectId, threadId) 在途打开期间，仅因 restorationOwner 刷新不清空 opening，避免页面在 Host 成为孤儿。
  useLayoutEffect(() => {
    pending.current = null;
  }, [generation, request]);

  function queue(create = false, targetUrl?: string) {
    if (opening.current) return;
    const intent: Intent = {
      projectId,
      threadId,
      targetUrl,
      kind: create ? "create" : "resume",
      address: {},
      controller: new AbortController(),
    };
    pending.current = intent;
    lastIntent.current = intent;
    setSequence((value) => value + 1);
  }

  function currentIntent() {
    const intent = lastIntent.current;
    const owner = ownerRef.current;
    if (
      owner.projectId === projectId &&
      owner.threadId === threadId &&
      intent?.projectId === projectId &&
      intent.threadId === threadId
    )
      return intent;
  }

  function isOpening() {
    return (
      !!opening.current &&
      !!inFlightPromise.current &&
      opening.current.projectId === ownerRef.current.projectId &&
      opening.current.threadId === ownerRef.current.threadId
    );
  }

  /**
   * 慢打开期间点击重试：若当前归属仍有在途打开则直接汇合并等待其结果，不发重复写入；
   * 若前次尝试已确定失败，则沿用原 URL 与 create/resume 意图重新排队（不递增 sequence 避免双重重挂）。
   */
  function retry(submission?: Intent["queuedUrl"]): "joined" | "queued" {
    const prior = currentIntent();
    if (prior && (opening.current === prior || pending.current === prior)) {
      if (submission) prior.queuedUrl = submission;
      return opening.current === prior ? "joined" : "queued";
    }
    const intent: Intent = {
      projectId,
      threadId,
      kind: "resume",
      address: {},
      ...prior,
      queuedUrl: submission,
      controller: new AbortController(),
      retrying: true,
    };
    pending.current = intent;
    lastIntent.current = intent;
    return "queued";
  }

  function selectPage(pageId: string, intent: Intent | null) {
    if (intent) handoff.current = { intent, pageId };
    lastIntent.current = null;
    ownerRef.current.select(pageId);
  }

  function addressFor(pageId: string) {
    const result = handoff.current;
    if (
      result?.pageId === pageId &&
      result.intent.projectId === projectId &&
      result.intent.threadId === threadId
    )
      return result.intent.address;
  }

  /** 刷新状态或重试前核对当前工作区是否已有迟到落定的页面，有则直接选中并消费原意图，不触发新写入。 */
  async function reconcile(): Promise<boolean> {
    if (pending.current || isOpening()) return false;
    const owner = ownerRef.current;
    const intent = lastIntent.current;
    const signal = intent?.controller.signal;
    if (!owner.awaiting || !owner.projectId || !owner.threadId) return false;
    const value = await owner.request({ operation: "state", reconcile: "explicit" });
    if (
      !ownerRef.current.awaiting ||
      signal?.aborted ||
      lastIntent.current !== intent ||
      ownerRef.current.projectId !== owner.projectId ||
      ownerRef.current.threadId !== owner.threadId
    )
      return false;
    const pageId = settledPage(intent, value);
    if (!pageId) return false;
    pending.current = null;
    selectPage(pageId, intent);
    return true;
  }

  async function ready() {
    if (isOpening()) return inFlightPromise.current!;
    const intent = pending.current;
    if (
      !ownerRef.current.awaiting ||
      !intent ||
      opening.current ||
      intent.projectId !== ownerRef.current.projectId ||
      intent.threadId !== ownerRef.current.threadId
    )
      return;
    // 在第一次异步读取之前消费。未知结果、迟到状态和面板重挂载均不能再次触发写入。
    pending.current = null;
    opening.current = intent;
    lastIntent.current = intent;
    const stillOwned = () =>
      opening.current === intent &&
      ownerRef.current.awaiting &&
      ownerRef.current.projectId === intent.projectId &&
      ownerRef.current.threadId === intent.threadId;
    const runAttempt = (async () => {
      try {
        let value = await ownerRef.current.request({ operation: "state", reconcile: "explicit" });
        if (!stillOwned()) return;
        const url = intent.targetUrl;
        const recovered = intent.retrying && settledPage(intent, value);
        // 只把建页前不存在的标签视作迟到结果。显式新提交仍须走下方的导航队列。
        if (!recovered && (intent.kind === "create" || !value.workspace?.selectedPageId)) {
          if (intent.kind === "create") {
            const pages = value.workspace?.pages ?? [];
            intent.priorPageIds = new Set(pages.map((page: { pageId: string }) => page.pageId));
            if (value.workspace?.selectedPageId)
              intent.priorPageIds.add(value.workspace.selectedPageId);
          }
          value = await ownerRef.current.request(
            url
              ? { operation: "openLink", url }
              : {
                  operation: "newPage",
                  userIntent: intent.kind === "create",
                  signal: intent.controller.signal,
                },
          );
        } else if (!recovered && url && value.browser?.pageId) {
          value = await ownerRef.current.request({
            operation: "navigate",
            pageId: value.browser.pageId,
            url,
          });
        }
        if (!stillOwned()) return;
        const pageId = settledPage(intent, value);
        if (!pageId) throw Error("UNKNOWN");
        // 先消费再派发。导航响应丢失时只保留草稿，不在刷新或重试打开时重放。
        while (intent.queuedUrl) {
          const { url: submitted, value: draft } = intent.queuedUrl;
          intent.queuedUrl = undefined;
          const next = await ownerRef.current.request({
            operation: "navigate",
            pageId,
            url: submitted,
            signal: intent.controller.signal,
            sessionId: value.workspace.workspaceId,
            pageGeneration: value.pageGeneration,
            documentGeneration: value.documentGeneration,
          });
          if (!stillOwned()) return;
          if (
            next.workspace?.selectedPageId !== pageId ||
            next.workspace.workspaceId !== value.workspace.workspaceId
          )
            throw Error("STALE_GENERATION");
          if (intent.address.value === draft) intent.address.value = undefined;
          if (queuedAddress(intent) === submitted) intent.queuedUrl = undefined;
          value = next;
        }
        selectPage(pageId, intent);
      } catch (error) {
        intent.queuedUrl = undefined;
        throw error;
      } finally {
        if (opening.current === intent) {
          opening.current = null;
          inFlightPromise.current = null;
        }
      }
    })();
    inFlightPromise.current = runAttempt;
    return runAttempt;
  }
  const active = currentIntent();
  return {
    address: active?.address,
    addressFor,
    submit(url: string) {
      const intent = currentIntent();
      if (!intent || (pending.current !== intent && opening.current !== intent)) return false;
      intent.queuedUrl = { url, value: intent.address.value };
      return true;
    },
    queue,
    ready,
    retry,
    reconcile,
    clear,
    sequence,
    targetUrl: active?.targetUrl,
  };
}
