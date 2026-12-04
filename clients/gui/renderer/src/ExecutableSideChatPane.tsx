import { useI18n } from "./i18n/IntlProvider.js";
import { errorText } from "./errors/errorCopy.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Composer, sending } from "./Composer.js";
import { Messages } from "./Messages.js";
import { useConversationEscape } from "./useConversationEscape.js";
import { registerTransientComposer, composerDraftStorage } from "./composerDraftStorage.js";
import {
  addConversationSelection,
  conversationSelectionScope,
  selectionLimitMessage,
} from "./conversationSelectionReference.js";
import {
  useBrowserWorkspace,
  browserPageId,
  browserTabId,
} from "./app-shell/useBrowserWorkspace.js";
import { Preview } from "./Preview.js";
import { GitPane } from "./GitPane.js";
import { WorkspaceFilePane, confirmCloseFiles } from "./WorkspaceFilePane.js";
import { WorkspaceFileTree } from "./workspace-file-tree/WorkspaceFileTree.js";
import { AgentConversationPane } from "./AgentConversationPane.js";
import { McpSettings, TaskSkillsSettings } from "./settings/ResourceSettings.js";
import { ContextPane } from "./ContextPane.js";
import { ProcessesPane } from "./ProcessesPane.js";
import { PlanPane } from "./PlanPane.js";
import { SavedPermissionsPane } from "./SavedPermissionsPane.js";
import { ImageAnnotationPane } from "./ImageAnnotationViews.js";
import { setImageAnnotationEditing, type ImageAnnotationTarget } from "./imageAnnotations.js";
import { EmptyState } from "@areal/ui";
import { SideChatIcon } from "./interfaceIcons.js";
import { usePendingMessage } from "./pendingMessage.js";
import { Button } from "./components/ui/button.js";
import { call, type Action, type Data, type PlatformServices } from "./services.js";
import type { SideChatTab, SideResourceBinding } from "./useSideChatTabs.js";
import "./SideChat.css";

export function ExecutableSideChatPane({
  tab,
  project,
  services,
  dark,
  active,
  resource,
  executionBlocked,
  onNew,
  onOpenResource,
  onBackToChat,
  onBinding,
  onInspectClose,
}: {
  tab: SideChatTab;
  project: Data;
  projects: Data[];
  services: PlatformServices;
  dark: boolean;
  active: boolean;
  resource: string;
  executionBlocked: boolean;
  onNew: () => void;
  onOpenResource: (resource: string) => void;
  onRemoveResource: (resource: string) => void;
  onBackToChat: () => void;
  onBinding: (binding: SideResourceBinding | null) => void;
  onInspectClose: () => void;
}) {
  const { t } = useI18n();
  const pending = usePendingMessage(`areal-gui:draft:${project.id}:${tab.childId}`);
  const action: Action = useCallback<Action>(
    (name, params) =>
      call(
        services,
        name,
        name === "workspace" &&
          "projectId" in params &&
          params.projectId === project.id &&
          !("threadId" in params && params.threadId)
          ? { ...params, threadId: tab.childId }
          : params,
      ),
    [services, project.id, tab.childId],
  );
  const fileOpen = useMemo<PlatformServices["fileOpen"]>(
    () =>
      services.fileOpen
        ? (request) =>
            services.fileOpen!(
              "projectId" in request && request.projectId === project.id
                ? { ...request, threadId: tab.childId }
                : request,
            )
        : undefined,
    [services.fileOpen, project.id, tab.childId],
  );
  registerTransientComposer(project.id, tab.childId);
  const pane = useRef<HTMLElement>(null);
  const [error, setError] = useState("");
  const setResource = (name: string) => (name ? onOpenResource(name) : onBackToChat());
  const onFile = (path: string) =>
    onOpenResource(
      `file:${path.startsWith(project.root + "/") ? path.slice(project.root.length + 1) : path}`,
    );
  const [review, setReview] = useState<{ threadId: string; turnId: string }>();
  const [annotation, setAnnotation] = useState<ImageAnnotationTarget | null>(null);
  const thread = project.state?.threads?.[tab.childId];
  const owned =
    thread?.conversation?.kind === "side" &&
    thread.conversation.policy?.kind === "sideExecutableV2" &&
    thread.conversation.origin?.sourceThreadId === tab.parentId;
  useEffect(() => {
    let current = true;
    if (!project.state?.connected) return;
    void action("open", { projectId: project.id, threadId: tab.childId }).catch((cause) => {
      if (!current) return;
      setError(errorText(t, cause));
    });
    return () => {
      current = false;
    };
  }, [action, project.id, tab.childId, project.state?.connected]);
  // 侧栏打开期间向 Host 订阅该会话，卸载时退订。
  useEffect(
    () => services.reads?.watch?.({ projectId: project.id, threadId: tab.childId }),
    [services.reads, project.id, tab.childId],
  );
  useConversationEscape({
    pane,
    project,
    thread,
    action,
    enabled: active && owned && !executionBlocked && !tab.closeRequestId,
    onError: setError,
  });
  const browser = useBrowserWorkspace(services, project.id, tab.childId, browserPageId(resource));
  const openBrowser = useCallback(
    async (url?: string) => {
      let state = await browser.request({ operation: "state" });
      if (!state.workspace?.selectedPageId) state = await browser.request({ operation: "newPage" });
      const pageId = state.browser?.pageId ?? state.workspace?.selectedPageId;
      if (!pageId) return;
      if (url) await browser.request({ operation: "navigate", pageId, url });
      await browser.request({ operation: "selectPage", pageId });
      setResource(browserTabId(pageId));
    },
    [browser.request],
  );
  const onLink = useCallback(
    (url: string) => {
      void services
        .preview({ operation: "openLink", projectId: project.id, threadId: tab.childId, url })
        .then((result) => {
          if (result.destination === "internal") return openBrowser(result.url);
        })
        .catch((cause) => setError(errorText(t, cause)));
    },
    [services, project.id, tab.childId, openBrowser],
  );
  useEffect(
    () =>
      services.onPreviewEvent?.((event) => {
        if (
          event.kind === "reveal" &&
          event.projectId === project.id &&
          event.threadId === tab.childId &&
          active
        )
          setResource(browserTabId(event.pageId));
      }),
    [services, project.id, tab.childId, active],
  );
  const bindingCallback = useRef(onBinding);
  bindingCallback.current = onBinding;
  const binding = useRef<SideResourceBinding>({ close: async () => {} });
  binding.current = {
    close: async (name) => {
      if (name.startsWith("browser:"))
        await browser.request({
          operation: "release",
          pageId: browserPageId(name),
          userIntent: true,
        });
      else if (
        name.startsWith("file:") &&
        !confirmCloseFiles(project.id, [name.slice(5)], project.root)
      )
        throw new Error(t("chat.side.fileUnsaved"));
    },
  };
  useEffect(() => {
    bindingCallback.current({ close: (name) => binding.current.close(name) });
    return () => bindingCallback.current(null);
  }, []);
  const readTurnReview = useCallback(
    (turnId: string, itemId?: string) =>
      action("workspace", {
        operation: "turnReview",
        projectId: project.id,
        threadId: tab.childId,
        turnId,
        itemId,
      }),
    [action, project.id, tab.childId],
  );
  const openReview = (threadId: string, turnId: string) => {
    setReview({ threadId, turnId });
    setResource("changes");
  };
  const onReview = (turnId: string) => openReview(tab.childId, turnId);
  useEffect(() => {
    if (!annotation) return;
    setImageAnnotationEditing(annotation.draftKey, true);
    return () => setImageAnnotationEditing(annotation.draftKey, false);
  }, [annotation]);
  const renderResource = () => {
    if (annotation)
      return (
        <ImageAnnotationPane
          file={annotation.file}
          onDone={() => {
            const focus = annotation.returnFocus;
            setAnnotation(null);
            requestAnimationFrame(focus);
          }}
        />
      );
    if (resource.startsWith("browser:"))
      return (
        <Preview
          services={services}
          projectId={project.id}
          threadId={tab.childId}
          pageId={browserPageId(resource)!}
          state={browser.state}
          requestPage={browser.request}
          thread={thread}
          action={action}
          onReview={onReview}
          onError={setError}
          onTool={(itemId) => {
            setResource("");
            requestAnimationFrame(() =>
              pane.current
                ?.querySelector(`[data-tool-id="${CSS.escape(itemId)}"]`)
                ?.scrollIntoView({ block: "center" }),
            );
          }}
        />
      );
    if (resource === "changes")
      return (
        <GitPane
          projectId={project.id}
          threadId={review?.threadId ?? tab.childId}
          root={project.root}
          action={action}
          turnId={thread?.turns?.findLast((turn: Data) => turn.status !== "inProgress")?.id}
          reviewRequest={review ? { turnId: review.turnId } : undefined}
          onReveal={onFile}
          onFile={onFile}
          fileOpen={fileOpen}
          commentsDisabled={
            executionBlocked ||
            !!tab.closeRequestId ||
            (!!review && review.threadId !== tab.childId)
          }
        />
      );
    if (resource.startsWith("file:"))
      return (
        <WorkspaceFilePane
          projectId={project.id}
          root={project.root}
          path={resource.slice(5)}
          action={action}
          onDirty={() => {}}
          onLink={onLink}
          fileOpen={fileOpen}
          filesOpen={false}
          onToggleFiles={() => setResource("files")}
        />
      );
    if (resource === "files")
      return (
        <WorkspaceFileTree
          projectId={project.id}
          root={project.root}
          action={action}
          onClose={() => setResource("")}
          onOpen={onFile}
          activePath=""
        />
      );
    if (resource.startsWith("agent:")) {
      const childId = resource.slice(6);
      return (
        <AgentConversationPane
          project={project}
          parentId={project.state?.threads?.[childId]?.parentThreadId ?? tab.childId}
          childId={childId}
          action={action}
          dark={dark}
          onLink={onLink}
          onFile={onFile}
          onReview={openReview}
          onAgent={(id) => setResource(`agent:${id}`)}
        />
      );
    }
    const props = { project, thread, action };
    if (resource === "MCP") return <McpSettings {...props} />;
    if (resource === "Skills") return <TaskSkillsSettings {...props} />;
    if (resource === "context") return <ContextPane {...props} />;
    if (resource === "processes")
      return (
        <ProcessesPane
          {...props}
          onOpenService={(url) => {
            void openBrowser(url).catch((cause) => setError(errorText(t, cause)));
          }}
        />
      );
    if (resource === "plan") return <PlanPane {...props} />;
    if (resource === "permissions") return <SavedPermissionsPane {...props} />;
    return null;
  };
  return (
    <section
      ref={pane}
      className="side-chat-pane"
      data-testid="side-chat-pane"
      data-thread-id={tab.childId}
      aria-label={t("chat.side.numbered", { ordinal: tab.ordinal })}
    >
      {(resource || annotation) && (
        <div className="side-chat-toolbar">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onBackToChat();
              setAnnotation(null);
            }}
          >
            {t("chat.side.back")}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {tab.closeRequestId && (
        <p role="status" className="notice">
          {tab.closeError || t("chat.side.closing")}
          <Button variant="ghost" size="sm" onClick={onInspectClose}>
            {t("chat.side.inspectClose")}
          </Button>
        </p>
      )}
      {resource || annotation ? (
        <div className="side-chat-resource">{renderResource()}</div>
      ) : owned ? (
        <>
          <div className="side-chat-transcript">
            {!thread?.turns?.length && !pending ? (
              <div className="side-chat-empty">
                <EmptyState
                  size="compact"
                  icon={<SideChatIcon size={20} />}
                  title={t("chat.side.emptyTitle")}
                  description={t("chat.side.emptyDescription")}
                />
              </div>
            ) : (
              <Messages
                project={project}
                thread={thread}
                action={action}
                decisionShown
                dark={dark}
                onLink={onLink}
                onFile={onFile}
                fileOpen={fileOpen}
                onReview={onReview}
                readTurnReview={readTurnReview}
                onAgent={(id) => setResource(`agent:${id}`)}
                onAddSelection={(reference) => {
                  const key = `areal-gui:draft:${project.id}:${tab.childId}`;
                  if (
                    sending.has(key) ||
                    composerDraftStorage.getItem(`${key}:pending`) ||
                    composerDraftStorage.getItem(`${key}:queue-edit`)
                  )
                    return;
                  const result = addConversationSelection(
                    conversationSelectionScope(project.id, tab.childId),
                    reference,
                  );
                  if (!result.ok) setError(selectionLimitMessage(t, result.reason));
                }}
              />
            )}
          </div>
          <Composer
            inputTestId="side-chat-input"
            submitTestId="side-chat-send"
            project={project}
            thread={thread}
            executionBlocked={executionBlocked || !!tab.closeRequestId}
            action={action}
            readAction={action}
            onPanel={(name) =>
              name === "preview"
                ? void openBrowser().catch((cause) => setError(errorText(t, cause)))
                : setResource(name)
            }
            onNew={onNew}
            onAnnotate={setAnnotation}
          />
        </>
      ) : (
        <p className="notice" role="status">
          {t("chat.side.reading")}
        </p>
      )}
    </section>
  );
}
