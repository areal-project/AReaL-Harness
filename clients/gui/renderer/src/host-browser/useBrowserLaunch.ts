import { useLayoutEffect, useRef, useState } from "react";
import type { BrowserWorkspaceRequest } from "../app-shell/useBrowserWorkspace.js";
import type { Data } from "../services.js";

type Intent = {
  projectId: string;
  threadId: string;
  targetUrl?: string;
  kind: "create" | "resume";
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
  const ownerRef = useRef({ projectId, threadId, awaiting, select });
  ownerRef.current = { projectId, threadId, awaiting, select };
  const [sequence, setSequence] = useState(0);
  function clear() {
    pending.current = null;
    opening.current = null;
  }
  useLayoutEffect(() => {
    if (!awaiting) clear();
  }, [awaiting]);
  useLayoutEffect(() => clear, [projectId, threadId]);
  // 同一 (projectId, threadId) 在途打开期间，仅因 restorationOwner 刷新不清空 opening，避免页面在 Host 成为孤儿。
  useLayoutEffect(() => {
    pending.current = null;
  }, [generation, request]);

  function queue(create = false, targetUrl?: string) {
    if (opening.current) return;
    pending.current = { projectId, threadId, targetUrl, kind: create ? "create" : "resume" };
    setSequence((value) => value + 1);
  }

  async function ready() {
    const intent = pending.current;
    if (
      !awaiting ||
      !intent ||
      opening.current ||
      intent.projectId !== projectId ||
      intent.threadId !== threadId
    )
      return;
    // 在第一次异步读取之前消费。未知结果、迟到状态和面板重挂载均不能再次触发写入。
    pending.current = null;
    opening.current = intent;
    const stillOwned = () =>
      opening.current === intent &&
      ownerRef.current.awaiting &&
      ownerRef.current.projectId === intent.projectId &&
      ownerRef.current.threadId === intent.threadId;
    try {
      let value = await request({ operation: "state" });
      if (!stillOwned()) return;
      const url = intent.targetUrl;
      if (intent.kind === "create" || !value.workspace?.selectedPageId) {
        value = await request(
          url
            ? { operation: "openLink", url }
            : { operation: "newPage", userIntent: intent.kind === "create" },
        );
      } else if (url && value.browser?.pageId) {
        value = await request({ operation: "navigate", pageId: value.browser.pageId, url });
      }
      if (!stillOwned()) return;
      const pageId = value.workspace?.selectedPageId;
      if (!pageId) throw Error("UNKNOWN");
      ownerRef.current.select(pageId);
    } finally {
      if (opening.current === intent) opening.current = null;
    }
  }
  return {
    queue,
    ready,
    clear,
    sequence,
    targetUrl: pending.current?.targetUrl ?? opening.current?.targetUrl,
  };
}
