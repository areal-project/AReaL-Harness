import { useLayoutEffect, useRef, useState } from "react";
import type { BrowserWorkspaceRequest } from "../app-shell/useBrowserWorkspace.js";
import type { Data } from "../services.js";

type Intent = {
  projectId: string;
  threadId: string;
  targetUrl?: string;
  kind: "create" | "resume";
  retrying?: boolean;
};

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
  const ownerRef = useRef({ projectId, threadId, awaiting, select, request });
  ownerRef.current = { projectId, threadId, awaiting, select, request };
  const [sequence, setSequence] = useState(0);
  function clear() {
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
  }, [projectId, threadId]);
  // 同一 (projectId, threadId) 在途打开期间，仅因 restorationOwner 刷新不清空 opening，避免页面在 Host 成为孤儿。
  useLayoutEffect(() => {
    pending.current = null;
  }, [generation, request]);

  function queue(create = false, targetUrl?: string) {
    if (opening.current) return;
    const intent: Intent = { projectId, threadId, targetUrl, kind: create ? "create" : "resume" };
    pending.current = intent;
    lastIntent.current = intent;
    setSequence((value) => value + 1);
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
  function retry(): "joined" | "queued" {
    if (isOpening()) return "joined";
    if (!pending.current) {
      const prior = lastIntent.current;
      const preserved =
        prior &&
        prior.projectId === ownerRef.current.projectId &&
        prior.threadId === ownerRef.current.threadId
          ? prior
          : {
              projectId: ownerRef.current.projectId,
              threadId: ownerRef.current.threadId,
              kind: "resume" as const,
            };
      pending.current = { ...preserved, retrying: true };
      lastIntent.current = pending.current;
    }
    return "queued";
  }

  /** 刷新状态或重试前核对当前工作区是否已有迟到落定的页面，有则直接选中并消费原意图，不触发新写入。 */
  async function reconcile(): Promise<boolean> {
    if (isOpening()) return false;
    const owner = ownerRef.current;
    if (!owner.awaiting || !owner.projectId || !owner.threadId) return false;
    const value = await owner.request({ operation: "state", reconcile: "explicit" });
    if (
      !ownerRef.current.awaiting ||
      ownerRef.current.projectId !== owner.projectId ||
      ownerRef.current.threadId !== owner.threadId
    )
      return false;
    const pageId = value.workspace?.selectedPageId;
    if (!pageId) return false;
    pending.current = null;
    lastIntent.current = null;
    ownerRef.current.select(pageId);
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
        if (intent.retrying && value.workspace?.selectedPageId) {
          // 重试前原未决打开已在后台迟到落定：直接选中原页面并消费重试意图，避免重复开新标签与二次导航。
          lastIntent.current = null;
          ownerRef.current.select(value.workspace.selectedPageId);
          return;
        }
        if (intent.kind === "create" || !value.workspace?.selectedPageId) {
          value = await ownerRef.current.request(
            url
              ? { operation: "openLink", url }
              : { operation: "newPage", userIntent: intent.kind === "create" },
          );
        } else if (url && value.browser?.pageId) {
          value = await ownerRef.current.request({
            operation: "navigate",
            pageId: value.browser.pageId,
            url,
          });
        }
        if (!stillOwned()) return;
        const pageId = value.workspace?.selectedPageId;
        if (!pageId) throw Error("UNKNOWN");
        lastIntent.current = null;
        ownerRef.current.select(pageId);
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
  return {
    queue,
    ready,
    retry,
    reconcile,
    isOpening,
    clear,
    sequence,
    targetUrl:
      pending.current?.targetUrl ?? opening.current?.targetUrl ?? lastIntent.current?.targetUrl,
  };
}
