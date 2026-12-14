import React, { useCallback } from "react";
import type { BrowserDraftIssue } from "../draftComposerTypes.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import {
  browserPageId,
  browserTabId,
  isBrowserTab,
  useBrowserWorkspace,
} from "../app-shell/useBrowserWorkspace.js";
import { type PlatformServices } from "../services.js";
import { useSessionNavigation } from "../state/useSessionNavigation.js";
import { useWorkspacePanels } from "../state/useWorkspacePanels.js";
export function useWorkspacePreview(
  services: PlatformServices,
  session: ReturnType<typeof useSessionNavigation>,
  workspacePanels: ReturnType<typeof useWorkspacePanels>,
  setError: (message: string) => void,
) {
  const { project, projectId, threadId } = session;
  const { panel } = workspacePanels.view;
  const panelReturnTarget = React.useRef<{ element: HTMLElement; route: string } | null>(null);
  const previewOwner = React.useRef("");
  previewOwner.current = `${project?.id ?? ""}:${threadId}`;
  const browserWorkspace = useBrowserWorkspace(
    services,
    project?.id ?? "",
    threadId,
    browserPageId(panel),
  );
  const rememberPanelTrigger = useCallback(() => {
    const focused = document.activeElement;
    const element =
      focused?.getAttribute("role") === "menuitem"
        ? (document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]') ??
          focused)
        : focused;
    if (element instanceof HTMLElement && !element.closest(".side-panel"))
      panelReturnTarget.current = { element, route: `${projectId}:${threadId}` };
  }, [projectId, threadId]);
  const [draftIssue, setDraftIssue] = React.useState<{ owner: string; issue: BrowserDraftIssue }>();
  const openingBrowser = React.useRef<string | null>(null);
  const openBrowser = useCallback(
    async (create = false, url?: string) => {
      if (!project) return;
      const owner = `${project.id}:${threadId}`;
      if (openingBrowser.current === owner) return;
      openingBrowser.current = owner;
      if (!isBrowserTab(panel)) rememberPanelTrigger();
      if (services.capabilities?.native === false) {
        workspacePanels.exposePanel();
        workspacePanels.selectPanel("preview");
        openingBrowser.current = null;
        return;
      }
      let targetOwner = owner;
      try {
        let targetThread = threadId;
        if (!targetThread) {
          const prepared = await session.prepareBrowserDraft.current?.();
          if (!prepared || previewOwner.current !== owner) return;
          if (typeof prepared !== "string") {
            setDraftIssue({ owner, issue: prepared.issue });
            workspacePanels.exposePanel();
            workspacePanels.selectPanel("preview");
            return;
          }
          setDraftIssue(undefined);
          targetThread = prepared;
          session.recordWorkspaceLocation({ projectId: project.id, threadId: targetThread }, true);
          await session.selectConversation(project.id, targetThread);
        }
        targetOwner = `${project.id}:${targetThread}`;
        if (previewOwner.current !== targetOwner) return;
        const request = (params: Parameters<typeof browserWorkspace.request>[0]) =>
          threadId
            ? browserWorkspace.request(params)
            : services.preview({ ...params, projectId: project.id, threadId: targetThread });
        if (services.browserRuntime) {
          const runtime = await services.browserRuntime(project.id, targetThread, {
            action: "status",
          });
          if (previewOwner.current !== targetOwner) return;
          if (runtime.phase !== "ready") {
            workspacePanels.exposePanel();
            workspacePanels.selectPanel("preview");
            return;
          }
        }
        let value = await request({ operation: "state" });
        if (previewOwner.current !== targetOwner) return;
        if (create || !value.workspace?.selectedPageId) {
          value = await request(url ? { operation: "openLink", url } : { operation: "newPage" });
        } else if (url && value.browser?.pageId) {
          value = await request({ operation: "navigate", pageId: value.browser.pageId, url });
        }
        if (previewOwner.current !== targetOwner) return;
        const pageId = value.workspace?.selectedPageId;
        if (!pageId) return;
        workspacePanels.exposePanel();
        workspacePanels.selectPanel(browserTabId(pageId));
      } catch (cause) {
        if (previewOwner.current === targetOwner) setError((cause as Error).message);
      } finally {
        if (openingBrowser.current === owner) openingBrowser.current = null;
      }
    },
    [
      project?.id,
      threadId,
      browserWorkspace.request,
      panel,
      rememberPanelTrigger,
      services,
      session,
    ],
  );
  const onLink = useCallback(
    (url: string) => {
      if (services.capabilities?.native === false) {
        try {
          const target = new URL(url);
          if (["http:", "https:", "mailto:"].includes(target.protocol))
            window.open(target.href, "_blank", "noopener,noreferrer");
        } catch {}
        return;
      }
      if (!project) return;
      const owner = `${project.id}:${threadId}`;
      void services
        .preview({ operation: "openLink", projectId: project.id, threadId, url })
        .then((result) => {
          if (previewOwner.current !== owner || result.destination !== "internal") return;
          workspacePanels.exposePanel();
          if (services.browserFrames)
            workspacePanels.selectPanel(browserTabId(result.browser.pageId));
          else void openBrowser(false, result.url);
        })
        .catch((cause) => {
          if (previewOwner.current === owner) setError(currentErrorText(cause));
        });
    },
    [services, project?.id, threadId, openBrowser],
  );
  const subscribeReveals = () =>
    services.onPreviewEvent?.((event) => {
      // 仅呈现当前聊天已由 Core 批准的页面，不切换后台聊天或重放导航。
      if (
        event.kind !== "reveal" ||
        previewOwner.current !== `${event.projectId}:${event.threadId}`
      )
        return;
      workspacePanels.selectLayout("split");
      workspacePanels.selectPanel(browserTabId(event.pageId));
    });
  return {
    previewOwner,
    browserDraftIssue: draftIssue?.owner === previewOwner.current ? draftIssue.issue : undefined,
    browserWorkspace,
    panelReturnTarget,
    rememberPanelTrigger,
    openBrowser,
    onLink,
    subscribeReveals,
  };
}
