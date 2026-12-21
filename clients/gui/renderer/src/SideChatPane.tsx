import { currentErrorText } from "./errors/currentErrorText.js";
import {
  FeedbackNotice,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  TitleTooltip,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@areal/ui-web";
import { ComposerActionButton } from "@areal/harness-ui/compositions";
import { feedbackProps } from "./i18n/IntlProvider.js";
import { sideSelection, sideAnchor, type SideSelection, type SideAnchor } from "./services.js";
import { errorText } from "./errors/errorCopy.js";
import { useComposerPrediction } from "./useComposerPrediction.js";
import { ContextMeter } from "./ContextMeter.js";
import { UiMessageError, useI18n } from "./i18n/IntlProvider.js";
import {
  readSubmissionIdentityJson,
  safeReadPreferenceJson,
  safeReadString,
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "./resilience/safeStorage.js";
import "./SideChat.layout.css";
import "@areal/harness-ui/side-chat.css";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type RefObject,
} from "react";
import { Messages } from "./Messages.js";
import { navigateToReadingTarget } from "./conversationReadingDom.js";
import { getTranscriptHandle } from "./messages/threadFindHighlights.js";
import type { VirtualTranscriptHandle } from "./messages/transcriptHandle.js";
import {
  useComposerPlugins,
  revalidateComposerPlugins,
  composerPluginIntent,
} from "./ComposerPlugins.js";
import { ConversationComposer } from "./ConversationComposer.js";
import { composerPending } from "./composerPending.js";
import { recoveredOutcome, type RecoveryOperation } from "./recoveryPresentation.js";
import type { LexicalChatInputHandle } from "./LexicalChatInput.js";
import { useApplicationPreferences } from "./settings/applicationPreferences.js";
import { SideChatIcon, MoreOptionsIcon, CloseIcon, StopIcon } from "./interfaceIcons.js";
import { AddPanelIcon } from "./app-shell/panelIcons.js";

import { RelatedSideChats } from "./RelatedSideChats.js";
import { SideDraftWorkspace } from "./side-draft-owner.js";
import { insertSideAnswer, makeBringBackPreview, sideSourceAdvanced } from "./side-bring-back.js";
import { composerDraftStorage } from "./composerDraftStorage.js";
import { sideStartConfiguration } from "./side-model-intent.js";
import { createSideRestore, type SideRestoreState } from "./side-restore.js";
import { usePlatformReads } from "./PlatformReadContext.js";
import { scheduleDelayedTask } from "./lib/scheduleIdle.js";
import type { Action, Data, PlatformServices } from "./services.js";
import {
  attachedReviewComments,
  consumeReviewComments,
  reviewContextParts,
  reviewCommentKey,
  useReviewComments,
} from "./reviewComments.js";

type StageSend = NonNullable<PlatformServices["writes"]>["stageSend"];

function sideWorkspace(instanceId: string, projectId: string, sourceThreadId: string) {
  return new SideDraftWorkspace(localStorage, {
    instanceId,
    projectId,
    sourceThreadId,
    randomId: () => crypto.randomUUID(),
  });
}

// 休眠清空了 Core 能力，只有本次 Host 连接上已选择的讨论可以先恢复观察。
export function hasSelectedSide(instanceId: string, projectId: string, sourceThreadId: string) {
  return (
    safeReadString(sideWorkspace(instanceId, projectId, sourceThreadId).selectionKey)?.startsWith(
      "side:",
    ) === true
  );
}

// 编辑器按服务、来源和具体草稿或 Side 隔离；切换目标会卸载旧编辑器。
export function SideChatPane({
  ownerId,
  stageSend,
  project,
  source,
  executionBlocked,
  action,
  dark,
  onPanel,
}: {
  stageSend?: StageSend;
  ownerId?: string;
  project: Data;
  source: Data;
  executionBlocked: boolean;
  action: Action;
  dark: boolean;
  onPanel: (name: string) => void;
}) {
  const { t } = useI18n();
  const instanceId = ownerId ?? project.core?.instanceId ?? "unknown";
  const workspace = useMemo(
    () => sideWorkspace(instanceId, project.id, source.id),
    [instanceId, project.id, source.id],
  );
  const canDraft = project.core?.features?.sidePreview === true;
  const [selected, setSelected] = useState(() => workspace.current());
  const [relatedOpen, setRelatedOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const choose = (next: { kind: string; id: string }) => {
    setSelected(next);
    setRelatedOpen(false);
    setContextOpen(false);
  };
  useEffect(() => {
    choose(workspace.current());
  }, [workspace]);
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ owner: string }>).detail;
      if (detail?.owner?.startsWith(workspace.prefix + ":")) choose(workspace.current());
    };
    window.addEventListener("areal-side-draft", receive);
    window.addEventListener("areal-side-selection", receive);
    return () => {
      window.removeEventListener("areal-side-draft", receive);
      window.removeEventListener("areal-side-selection", receive);
    };
  }, [workspace]);
  return (
    <section className="side-chat-pane" aria-label={t("chat.side.title")}>
      <div className="side-chat-toolbar">
        <TitleTooltip title={t("chat.side.new")}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("chat.side.new")}
            disabled={!canDraft}
            onClick={() => choose(workspace.newDraft())}
          >
            <AddPanelIcon />
          </Button>
        </TitleTooltip>
        <Popover open={relatedOpen} onOpenChange={setRelatedOpen}>
          <TitleTooltip title={t("chat.side.related")}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("chat.side.related")}
                >
                  <MoreOptionsIcon />
                </Button>
              }
            />
          </TitleTooltip>
          <PopoverContent align="end" variant="flush">
            <div className="side-chat-related flex flex-col gap-field p-2.5">
              <Button
                variant="ghost"
                size="none"
                type="button"
                aria-pressed={contextOpen}
                onClick={() => {
                  setContextOpen((open) => !open);
                  setRelatedOpen(false);
                }}
              >
                上下文与文件访问
              </Button>
              <RelatedSideChats
                project={project}
                sourceId={source.id}
                selectedId={selected.kind === "side" ? selected.id : ""}
                action={action}
                showNew={false}
                onSelect={(id) => choose(id ? workspace.selectSide(id) : workspace.newDraft())}
              />
              {workspace
                .availableDrafts()
                .filter((draft) => draft.id !== selected.id)
                .map((draft) => (
                  <Button
                    variant="row"
                    size="none"
                    align="start"
                    wrap
                    type="button"
                    key={draft.id}
                    disabled={!canDraft}
                    onClick={() => choose(workspace.selectDraft(draft.id))}
                  >
                    {safeReadString(workspace.pendingKey(draft)) ? "待核对的讨论" : "未发送的草稿"}
                  </Button>
                ))}
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <SideChatEditor
        key={workspace.owner(selected)}
        stageSend={stageSend}
        project={project}
        source={source}
        executionBlocked={executionBlocked || (selected.kind !== "side" && !canDraft)}
        action={action}
        dark={dark}
        workspace={workspace}
        selected={selected}
        onSelected={choose}
        onPanel={onPanel}
        contextOpen={contextOpen}
      />
    </section>
  );
}

type SideConfigureFlight = {
  requestId: string;
  revision?: number;
  status: "inFlight" | "awaitingProjection" | "unknown";
  operation?: RecoveryOperation;
};

const sideConfigureFlights = new Map<string, SideConfigureFlight>();
const sideConfigureListeners = new Set<() => void>();

function emitSideConfigureFlights() {
  for (const listener of sideConfigureListeners) listener();
}

function subscribeSideConfigureFlights(listener: () => void) {
  sideConfigureListeners.add(listener);
  return () => {
    sideConfigureListeners.delete(listener);
  };
}

function SideChatEditor({
  stageSend,
  project,
  source,
  executionBlocked,
  action,
  dark,
  workspace,
  selected,
  onSelected,
  contextOpen,
}: {
  project: Data;
  source: Data;
  executionBlocked: boolean;
  action: Action;
  dark: boolean;
  stageSend?: StageSend;
  workspace: SideDraftWorkspace;
  selected: { kind: string; id: string };
  onSelected: (next: { kind: string; id: string }) => void;
  onPanel: (name: string) => void;
  contextOpen: boolean;
}) {
  const prefs = useApplicationPreferences();
  const { t } = useI18n();
  const api = useRef<LexicalChatInputHandle | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const owner = workspace.owner(selected);
  const draftKey = workspace.draftKey(selected);
  const pendingKey = workspace.pendingKey(selected);
  const selectionKey = `${owner}:selection`;
  const anchorKey = `${owner}:anchor`;
  const previewKey = `${owner}:selection-preview`;
  const workspaceAccessKey = `${owner}:workspace-access`;
  const sideId = selected.kind === "side" ? selected.id : "";
  const platformReads = usePlatformReads();
  const sideTranscriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);
  const sourceLocateEpochRef = useRef(0);
  const [evidenceLocateNotice, setEvidenceLocateNotice] = useState<string | null>(null);
  useEffect(() => {
    sourceLocateEpochRef.current += 1;
    setEvidenceLocateNotice(null);
    return () => {
      sourceLocateEpochRef.current += 1;
    };
  }, [project.id, source.id, sideId]);

  const locateSourceEvidence = useCallback(
    async (sourceTurnId: string, sourceItemId?: string) => {
      const epoch = ++sourceLocateEpochRef.current;
      setEvidenceLocateNotice(null);
      const handle = getTranscriptHandle({
        projectId: project.id,
        threadId: source.id,
        scope: "main",
      });
      if (handle) {
        if (sourceItemId) {
          handle.revealItemInTurn(sourceTurnId, sourceItemId);
        }
        let result = await handle.scrollToTurn(sourceTurnId, {
          align: "center",
          behavior: "smooth",
          itemId: sourceItemId,
          intentEpoch: epoch,
        });
        if (sourceLocateEpochRef.current !== epoch) return;
        if (
          (result === "evicted" || result === "missing") &&
          sourceItemId &&
          platformReads?.ensureAnchor &&
          source.displayHistory?.viewGeneration
        ) {
          const ensured = await platformReads
            .ensureAnchor(
              handle.viewId,
              source.displayHistory.revision ?? 0,
              { turnId: sourceTurnId, itemId: sourceItemId },
              source.displayHistory.viewGeneration,
            )
            .catch(() => "missing");
          if (sourceLocateEpochRef.current !== epoch) return;
          if (ensured === "loaded" || ensured === "present") {
            handle.revealItemInTurn(sourceTurnId, sourceItemId);
            result = await handle.scrollToTurn(sourceTurnId, {
              align: "center",
              behavior: "smooth",
              itemId: sourceItemId,
              intentEpoch: epoch,
            });
            if (sourceLocateEpochRef.current !== epoch) return;
          }
        }
        if (result === "evicted" || result === "missing") {
          setEvidenceLocateNotice(
            "来源轮次已移出当前常驻历史或暂不可用，请向上翻阅来源历史后重试。",
          );
        }
        return;
      }
      const fallbackPane = document.querySelector<HTMLElement>(".conversation-pane");
      const target =
        (sourceItemId
          ? fallbackPane?.querySelector<HTMLElement>(
              `[data-side-item-id="${CSS.escape(sourceItemId)}"], [data-question-answer="${CSS.escape(sourceItemId)}"]`,
            )
          : null) ??
        fallbackPane?.querySelector<HTMLElement>(
          `section[data-turn-id="${CSS.escape(sourceTurnId)}"], [data-turn-id="${CSS.escape(sourceTurnId)}"]`,
        );
      if (target) {
        navigateToReadingTarget(target, { block: "center", behavior: "smooth" });
      } else {
        setEvidenceLocateNotice("来源会话当前未打开或目标轮次暂不可用，无法在来源定位。");
      }
    },
    [
      project.id,
      source.id,
      source.displayHistory?.viewGeneration,
      source.displayHistory?.revision,
      platformReads,
    ],
  );
  useEffect(() => {
    if (sideId)
      return platformReads?.watch?.({
        projectId: project.id,
        threadId: sideId,
        parentThreadId: source.id,
      });
  }, [platformReads, project.id, sideId, source.id]);
  const reviewKey = reviewCommentKey(project.id, sideId || "new");
  const reviewDraft = useReviewComments(reviewKey);
  const reviewComments = attachedReviewComments(reviewDraft.draft);
  const generation = project.core?.connectionGeneration ?? 0;
  const configKey = `${owner}:configuration`;
  const [draftConfig, setDraftConfig] = useState<Data | null>(() =>
    safeReadPreferenceJson<Data | null>(configKey, null),
  );
  const [text, setText] = useState(() => safeReadString(draftKey) ?? "");
  const pluginContext = {
    projectId: project.id,
    coreInstanceId: project.core?.instanceId,
    connectionGeneration: project.core?.connectionGeneration,
    sourceThreadId: source.id,
    ...(sideId
      ? { kind: "sideThread" as const, threadId: sideId }
      : { kind: "sideDraft" as const, draftId: selected.id }),
  };
  const plugins = useComposerPlugins({ project, context: pluginContext, draftKey, text, action });
  const workspaceReadAvailable = project.core?.features?.sideWorkspaceRead === true;
  const [workspaceAccess, setWorkspaceAccess] = useState<"none" | "readOnly">(() => {
    const saved = safeReadString(workspaceAccessKey);
    if (saved !== null) return saved === "readOnly" ? "readOnly" : "none";
    return workspaceReadAvailable ? "readOnly" : "none";
  });
  useEffect(() => {
    if (!sideId) safeWritePreference(workspaceAccessKey, workspaceAccess);
  }, [sideId, workspaceAccessKey, workspaceAccess]);
  const [pendingId, setPendingId] = useState(() => safeReadString(pendingKey) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => safeReadString(`${owner}:error`) ?? "");
  const [restoreState, setRestoreState] = useState<SideRestoreState>("idle");
  const restore = useMemo(() => createSideRestore(), [owner, generation]);
  const loading = restoreState === "loading";
  useEffect(() => () => restore.dispose(), [restore]);
  const [selection, setSelection] = useState<SideSelection | null>(() =>
    safeReadPreferenceJson<SideSelection | null>(
      selectionKey,
      null,
      (value): value is SideSelection => sideSelection(value),
    ),
  );
  const [anchor, setAnchor] = useState<SideAnchor | null>(() =>
    safeReadPreferenceJson<SideAnchor | null>(anchorKey, null, (value): value is SideAnchor =>
      sideAnchor(value),
    ),
  );
  const [selectionPreview, setSelectionPreview] = useState(() => safeReadString(previewKey) ?? "");
  const [evidence, setEvidence] = useState<Data[]>([]);
  const [evidenceCursor, setEvidenceCursor] = useState<string | null>(null);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceBusy, setEvidenceBusy] = useState(false);
  const [bringPreview, updateBringPreview] = useState<ReturnType<
    typeof makeBringBackPreview
  > | null>(() => workspace.bringBack(selected));
  const setBringPreview = (preview: ReturnType<typeof makeBringBackPreview> | null) => {
    workspace.saveBringBack(selected, preview);
    updateBringPreview(preview);
  };
  useEffect(() => {
    safeWritePreference(`${owner}:error`, error);
  }, [owner, error]);
  const [bringResult, setBringResult] = useState("");
  const mounted = useRef(true);
  const side = sideId
    ? (platformReads?.readWatched ? project.state?.watchedThreads : project.state?.threads)?.[
        sideId
      ]
    : undefined;
  const validSide =
    side?.id === sideId &&
    side?.conversation?.kind === "side" &&
    side.conversation.policy?.kind === "sideReadOnlyV1" &&
    side.conversation.origin?.sourceThreadId === source.id;
  const canSend =
    (validSide
      ? (side.executionConnected ?? project.state?.connected)
      : project.state?.connected) ||
    (validSide && !!stageSend && side.persistedHistory === true);
  const sending = useRef<AbortController | null>(null);
  const [pendingText, setPendingText] = useState("");
  const active =
    validSide &&
    !side.persistedHistory &&
    !side.staleHistory &&
    side.turns?.some((turn: Data) => turn.status === "inProgress");
  // 按讨论身份跨连接代际共享在途与 UNKNOWN 状态，避免重连重挂载后漏掉旧请求的未确认屏障。
  const configureFlightKey = sideId ? `${project.id}:${sideId}` : "";
  const configureFlight = useSyncExternalStore(subscribeSideConfigureFlights, () =>
    configureFlightKey ? sideConfigureFlights.get(configureFlightKey) : undefined,
  );
  const unknownConfigureKey = `${owner}:pending-configure`;
  const unknownConfigureOpKey = `${owner}:pending-configure-op`;
  const [unknownConfigureId, setUnknownConfigureId] = useState(() =>
    sideId ? (safeReadString(unknownConfigureKey) ?? "") : "",
  );
  const { configuring, pending: pendingUnsettled } = sideId
    ? composerPending(
        Array.isArray(project.pending) ? project.pending : [],
        sideId,
        configureFlight && configureFlight.status !== "unknown" ? configureFlight.requestId : null,
      )
    : { configuring: false, pending: false };
  const activeUnknownConfigureId =
    configureFlight?.status === "unknown" ? configureFlight.requestId : unknownConfigureId;
  const configureBusy = configuring || (!!configureFlight && configureFlight.status !== "unknown");
  const unsettled = pendingUnsettled || !!activeUnknownConfigureId;
  const config = validSide ? project.configurations?.[sideId] : (draftConfig ?? {});
  useEffect(() => {
    if (!configureFlightKey || !configureFlight || configureFlight.status !== "awaitingProjection")
      return;
    const pendingEntries = Array.isArray(project.pending) ? project.pending : [];
    const confirmed =
      configureFlight.revision === undefined ||
      (typeof config?.revision === "number" && config.revision > configureFlight.revision);
    if (
      confirmed &&
      !pendingEntries.some((entry: Data) => entry.params?.requestId === configureFlight.requestId)
    ) {
      if (sideConfigureFlights.get(configureFlightKey)?.requestId === configureFlight.requestId) {
        sideConfigureFlights.delete(configureFlightKey);
        emitSideConfigureFlights();
      }
    }
  }, [configureFlightKey, configureFlight, config?.revision, project.pending]);
  useEffect(() => {
    if (!activeUnknownConfigureId || !sideId || pendingUnsettled) return;
    let operation: RecoveryOperation | undefined =
      configureFlight?.status === "unknown" ? configureFlight.operation : undefined;
    if (!operation) {
      const loadedOp = readSubmissionIdentityJson<RecoveryOperation>(unknownConfigureOpKey);
      if (loadedOp.status === "ok") operation = loadedOp.value;
    }
    operation ??= project.outcomes?.[activeUnknownConfigureId]?.operation;
    const outcome = recoveredOutcome(project, activeUnknownConfigureId, sideId, operation);
    if (!outcome) return;
    safeRemoveItem(unknownConfigureKey);
    safeRemoveItem(unknownConfigureOpKey);
    if (
      configureFlightKey &&
      sideConfigureFlights.get(configureFlightKey)?.requestId === activeUnknownConfigureId
    ) {
      sideConfigureFlights.delete(configureFlightKey);
      emitSideConfigureFlights();
    }
    setUnknownConfigureId("");
    if (outcome.status === "failed" || outcome.accepted === false) {
      setError(errorText(t, outcome));
    } else {
      setError("");
    }
  }, [
    activeUnknownConfigureId,
    configureFlight,
    configureFlightKey,
    sideId,
    pendingUnsettled,
    project,
    unknownConfigureKey,
    unknownConfigureOpKey,
    t,
  ]);
  const sourceStatus =
    !project.state?.connected || !validSide
      ? "来源当前状态未知"
      : sideSourceAdvanced(source, side)
        ? "来源已推进；此讨论仍依据创建时快照"
        : !Number.isFinite(source.updatedAt) || !Number.isFinite(side.createdAt)
          ? "来源当前状态未知"
          : "依据创建时快照";
  const prepareBringBack = (answer: string, whole: boolean) => {
    const selectedText = window.getSelection()?.toString().trim() ?? "";
    const selectionNode = window.getSelection()?.anchorNode;
    const pane = document
      .querySelector<HTMLElement>(`[data-side-owner="${CSS.escape(owner)}"]`)
      ?.closest(".side-chat-pane");
    const withinPane = !!selectionNode && !!pane?.contains(selectionNode);
    const text = whole
      ? answer
      : withinPane && selectedText && answer.includes(selectedText)
        ? selectedText
        : "";
    if (!text) {
      setBringResult("请先选中这条回复中的文字，或明确选择整条回复。");
      return;
    }
    setBringPreview(
      makeBringBackPreview({
        storage: composerDraftStorage,
        owner: {
          instanceId: project.core?.instanceId ?? "unknown",
          projectId: project.id,
          sourceThreadId: source.id,
          sideThreadId: sideId,
          paneOwner: owner,
        },
        source,
        side,
        answer: text,
        insertionId: crypto.randomUUID(),
      }),
    );
    setBringResult("");
  };
  const confirmBringBack = () => {
    if (!bringPreview) return;
    const result = insertSideAnswer({
      storage: composerDraftStorage,
      preview: bringPreview,
      current: {
        owner: {
          instanceId: project.core?.instanceId ?? "unknown",
          projectId: project.id,
          sourceThreadId: source.id,
          sideThreadId: sideId,
          paneOwner: workspace.owner(workspace.current()),
        },
        source,
        side,
        connected: !!project.state?.connected,
      },
      dispatch: (key: string) => {
        window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
      },
    });
    if (result.status === "inserted") {
      setBringResult(
        result.changed
          ? "已追加到更新后的主会话草稿；请检查再发送。"
          : "已插入主会话草稿；请检查再发送。",
      );
      setBringPreview(null);
    } else if (result.status === "duplicate") setBringResult("这次内容已插入过主会话草稿。");
    else setBringResult("来源或目标已变化，未写入草稿。可复制预览文字。");
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sending.current?.abort();
    };
  }, []);
  useEffect(() => {
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ owner: string; text: string }>).detail;
      if (detail?.owner !== owner) return;
      const next = safeReadString(draftKey) ?? detail.text;
      setText(next);
      api.current?.setText(next);
      api.current?.focus();
    };
    window.addEventListener("areal-side-draft", refresh);
    return () => window.removeEventListener("areal-side-draft", refresh);
  }, [owner, draftKey]);
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ owner: string }>).detail;
      if (detail?.owner !== owner) return;
      setSelection(
        safeReadPreferenceJson<SideSelection | null>(
          selectionKey,
          null,
          (value): value is SideSelection => sideSelection(value),
        ),
      );
      setAnchor(
        safeReadPreferenceJson<SideAnchor | null>(anchorKey, null, (value): value is SideAnchor =>
          sideAnchor(value),
        ),
      );
      setSelectionPreview(safeReadString(previewKey) ?? "");
      const next = safeReadString(draftKey) ?? "";
      setText(next);
      api.current?.setText(next);
      api.current?.focus();
      setEvidence([]);
      setEvidenceCursor(null);
      setEvidenceOpen(false);
    };
    window.addEventListener("areal-side-selection", receive);
    return () => window.removeEventListener("areal-side-selection", receive);
  }, [owner, selectionKey, anchorKey, previewKey, draftKey]);
  const loadEvidence = async (cursor?: string) => {
    if (!validSide || evidenceBusy) return;
    setEvidenceBusy(true);
    setError("");
    try {
      const page = await action("side", {
        projectId: project.id,
        operation: "context",
        threadId: sideId,
        cursor,
        maxBytes: 4096,
      });
      if (!mounted.current || page.snapshotId !== side.conversation.referenceSnapshot?.snapshotId)
        return;
      setEvidence((rows) => (cursor ? [...rows, ...(page.evidence ?? [])] : (page.evidence ?? [])));
      setEvidenceCursor(page.nextCursor ?? null);
      setEvidenceOpen(true);
    } catch (cause) {
      if (mounted.current) setError(currentErrorText(cause));
    } finally {
      if (mounted.current) setEvidenceBusy(false);
    }
  };
  useEffect(() => {
    if (
      !sideId ||
      validSide ||
      side ||
      restoreState !== "idle" ||
      (!platformReads?.readWatched && !project.state?.connected)
    )
      return;
    void restore.load(
      () =>
        platformReads?.readWatched?.({
          projectId: project.id,
          threadId: sideId,
          parentThreadId: source.id,
        }) ?? action("open", { projectId: project.id, threadId: sideId }),
      (state, message) => {
        if (!mounted.current) return;
        setRestoreState(state);
        if (message) setError(message);
      },
    );
  }, [
    sideId,
    validSide,
    side,
    restoreState,
    restore,
    platformReads,
    source.id,
    project.id,
    project.state?.connected,
    action,
  ]);
  useEffect(() => {
    if (!sideId || !pendingId || busy) return;
    const result = recoveredOutcome(project, pendingId, sideId, {
      method: "turn/start",
      requestId: pendingId,
      target: { kind: "thread", threadId: sideId },
    });
    if (!result) return;
    safeRemoveItem(pendingKey);
    setPendingId("");
    if (result.status === "failed" || result.accepted === false)
      setError(t("chat.submission.retained"));
    else {
      safeRemoveItem(draftKey);
      setText("");
      api.current?.clear();
      setError("");
    }
  }, [project, sideId, pendingId, busy, pendingKey, draftKey, t]);
  const recover = useCallback(async () => {
    if (!pendingId || busy || sideId) return;
    const token = workspace.capture(generation);
    setBusy(true);
    setError("");
    try {
      const result = await action("side", {
        projectId: project.id,
        operation: "recover",
        requestId: pendingId,
      });
      if (!mounted.current || !workspace.isCurrent(token, generation)) return;
      if (!result.confirmed) {
        setError("首问结果仍待核对；不会自动重复提交。");
        return;
      }
      if (result.status === "failed" || result.accepted === false) {
        safeRemoveItem(pendingKey);
        setPendingId("");
        setError(result.message || "首问未完成，输入已保留。");
        return;
      }
      if (!result.threadId) return;
      workspace.acceptCreated(token, result.threadId, generation);
      safeRemoveItem(selectionKey);
      safeRemoveItem(anchorKey);
      safeRemoveItem(previewKey);
      safeRemoveItem(workspaceAccessKey);
      safeRemoveItem(configKey);
      setSelection(null);
      setAnchor(null);
      setSelectionPreview("");
      onSelected({ kind: "side", id: result.threadId });
    } catch (cause) {
      if (mounted.current && workspace.isCurrent(token, generation))
        setError(currentErrorText(cause));
    } finally {
      if (mounted.current && workspace.isCurrent(token, generation)) setBusy(false);
    }
  }, [
    pendingId,
    busy,
    action,
    project.id,
    pendingKey,
    draftKey,
    selectionKey,
    anchorKey,
    previewKey,
    workspaceAccessKey,
    workspace,
    generation,
    onSelected,
  ]);
  useEffect(() => {
    if (pendingId && project.state?.connected) void recover();
  }, [project.state?.connected]);
  const submit = async (value = api.current?.getMarkdown() ?? text) => {
    let question =
      value.trim() ||
      (!sideId && selection
        ? selectionPreview || (selection.kind === "userQuote" ? selection.text : "")
        : "");
    if (
      executionBlocked ||
      !question ||
      busy ||
      configureBusy ||
      pendingId ||
      unsettled ||
      active ||
      sending.current ||
      !canSend ||
      (sideId && (!validSide || side.desktop?.archived))
    )
      return;
    const token = workspace.capture(generation);
    const controller = new AbortController();
    sending.current = controller;
    const requestId = crypto.randomUUID();
    let dispatched = false;
    let release: (() => void) | undefined;
    let clearTimer: (() => void) | undefined;
    setBusy(true);
    setError("");
    try {
      if (sideId && stageSend) {
        setPendingText(value);
        clearTimer = scheduleDelayedTask(
          () => controller.abort(new DOMException("Timeout", "TimeoutError")),
          30_000,
        );
        release = stageSend(
          project.id,
          sideId,
          requestId,
          () => {
            controller.signal.throwIfAborted();
            if (
              !workspace.isCurrent(token, generation) ||
              !writeSubmissionIdentity(pendingKey, requestId).ok
            )
              throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
            dispatched = true;
            clearTimer?.();
            setPendingText("");
            setPendingId(requestId);
          },
          controller.signal,
          true,
        );
      }
      const references = await revalidateComposerPlugins(
        action,
        pluginContext,
        draftKey,
        value,
        t("chat.composer.pluginReferenceUnavailable"),
      );
      const intent = composerPluginIntent(references, (name) =>
        t("chat.composer.pluginReferenceIntent", { name }),
      );
      if (intent) question += `\n\n${intent}`;
      if (sideId) {
        controller.signal.throwIfAborted();
        const params = {
          projectId: project.id,
          threadId: sideId,
          text: question,
          requestId,
          ...(reviewComments.length ? { contextParts: reviewContextParts(reviewComments) } : {}),
        };
        if (release) {
          const submission = action("send", params).finally(release);
          release = undefined;
          await Promise.race([
            submission,
            new Promise<never>((_, reject) =>
              controller.signal.addEventListener(
                "abort",
                () => {
                  if (!dispatched) reject(controller.signal.reason);
                },
                { once: true },
              ),
            ),
          ]);
          safeRemoveItem(pendingKey);
          if (mounted.current) setPendingId("");
        } else await action("side", { ...params, operation: "send" });
      } else {
        if (!writeSubmissionIdentity(pendingKey, requestId).ok) {
          throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
        }
        setPendingId(requestId);
        const result = await action("side", {
          projectId: project.id,
          operation: "start",
          sourceThreadId: source.id,
          workspaceAccess,
          text: question,
          requestId,
          ...(selection ? { selection } : {}),
          ...(anchor ? { anchor } : {}),
          ...(reviewComments.length ? { contextParts: reviewContextParts(reviewComments) } : {}),
          ...sideStartConfiguration(draftConfig),
        });
        if (!mounted.current || !workspace.isCurrent(token, generation)) return;
        workspace.acceptCreated(token, result.threadId, generation);
        safeRemoveItem(workspaceAccessKey);
        safeRemoveItem(configKey);
        onSelected({ kind: "side", id: result.threadId });
      }
      if (!mounted.current || !workspace.isCurrent(token, generation)) return;
      plugins.clear();
      consumeReviewComments(reviewKey, reviewComments);
      workspace.clearAfterSend(token, generation);
      safeRemoveItem(selectionKey);
      safeRemoveItem(anchorKey);
      safeRemoveItem(previewKey);
      setSelection(null);
      setAnchor(null);
      setSelectionPreview("");
      setText("");
      api.current?.clear();
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean };
      if (!mounted.current || !workspace.isCurrent(token, generation)) return;
      if (!failure.submissionUnknown && (!sideId || dispatched)) {
        safeRemoveItem(pendingKey);
        setPendingId("");
      }
      if (controller.signal.aborted && controller.signal.reason.name === "AbortError") return;
      setError(
        sideId && stageSend && !dispatched && !(failure instanceof UiMessageError)
          ? t("chat.submission.retained")
          : errorText(t, failure),
      );
    } finally {
      clearTimer?.();
      release?.();
      sending.current = null;
      if (mounted.current && workspace.isCurrent(token, generation)) {
        setBusy(false);
        setPendingText("");
      }
    }
  };
  const configure = async (values: Data) => {
    if (
      busy ||
      configureBusy ||
      pendingId ||
      unsettled ||
      active ||
      !project.state?.connected ||
      (sideId && (!validSide || side.desktop?.archived))
    )
      return;
    if (!sideId) {
      const next = {
        ...draftConfig,
        parameters: Object.hasOwn(values, "model")
          ? values.model === undefined
            ? undefined
            : {}
          : draftConfig?.parameters,
        ...values,
      };
      safeWritePreference(configKey, JSON.stringify(next));
      setDraftConfig(next);
      return;
    }
    if (executionBlocked || !config || !configureFlightKey) return;
    if (sideConfigureFlights.has(configureFlightKey)) return;
    const token = workspace.capture(generation);
    const activeSideId = sideId;
    const requestId = crypto.randomUUID();
    const flightKey = configureFlightKey;
    sideConfigureFlights.set(flightKey, {
      requestId,
      revision: config.revision,
      status: "inFlight",
    });
    emitSideConfigureFlights();
    setError("");
    try {
      await action("configure", {
        projectId: project.id,
        threadId: activeSideId,
        requestId,
        expectedRevision: config?.revision,
        ...values,
      });
      const current = sideConfigureFlights.get(flightKey);
      if (current?.requestId === requestId) {
        sideConfigureFlights.set(flightKey, { ...current, status: "awaitingProjection" });
        emitSideConfigureFlights();
      }
    } catch (cause) {
      const failure = cause as Error & {
        submissionUnknown?: boolean;
        requestId?: string;
        outcome?: Data;
      };
      if (failure.submissionUnknown) {
        const originalId = failure.requestId ?? requestId;
        const operation = failure.outcome?.operation as RecoveryOperation | undefined;
        // 存储配额不足时仍必须经共享 store 转为 UNKNOWN，避免永久停留在 inFlight。
        writeSubmissionIdentity(unknownConfigureKey, originalId);
        if (operation) {
          writeSubmissionIdentity(unknownConfigureOpKey, JSON.stringify(operation));
        }
        // 在途直接转为 UNKNOWN 并通过共享 store 通知已重挂载的同讨论编辑器，避免切走再切回后提前解锁。
        sideConfigureFlights.set(flightKey, {
          requestId: originalId,
          status: "unknown",
          operation,
        });
        emitSideConfigureFlights();
        if (mounted.current && workspace.isCurrent(token, generation)) {
          setUnknownConfigureId(originalId);
        }
      } else {
        if (sideConfigureFlights.get(flightKey)?.requestId === requestId) {
          sideConfigureFlights.delete(flightKey);
          emitSideConfigureFlights();
        }
        if (mounted.current && workspace.isCurrent(token, generation)) {
          setError(errorText(t, failure));
        }
      }
    }
  };
  useEffect(() => {
    api.current?.focus();
  }, []);
  const stop = () => {
    if (executionBlocked) return;
    const turn = side?.turns?.find((item: Data) => item.status === "inProgress");
    if (validSide && turn)
      void action("stop", {
        projectId: project.id,
        threadId: sideId,
        turnId: turn.id,
        requestId: crypto.randomUUID(),
      }).catch((cause: Error) => setError(errorText(t, cause)));
  };
  const editorDisabled =
    !canSend ||
    busy ||
    !!pendingId ||
    unsettled ||
    (!!sideId && (!validSide || side.desktop?.archived));
  const disabled = editorDisabled || executionBlocked;
  const nextPrompt = useComposerPrediction({
    project,
    thread: validSide ? side : undefined,
    action,
    enabled: prefs.nextPromptSuggestions,
    eligible: !!validSide && !disabled && !active && !selection && !bringPreview && !loading,
  });
  return (
    <>
      <div className="side-chat-information" hidden={!contextOpen}>
        {validSide && (
          <p role="status">
            {sourceStatus}
            {active && (
              <> · {side.desktop?.sideCapacityStatus === "waiting" ? "等待模型容量" : "正在生成"}</>
            )}
          </p>
        )}
        <section className="side-chat-context" aria-label="会话上下文与文件访问">
          <p className="text-foreground-subtle">
            来源：{source.preview || source.id}。
            {validSide
              ? sourceStatus
              : anchor?.kind === "turn"
                ? `首问锚定轮次 ${anchor.turnId} 之后的持久证据`
                : "首问发送时冻结最新持久观察"}
            。
            {validSide && side.conversation.policy?.workspaceAccess === "readOnly"
              ? "可只读查询当前工作区；文件内容可能与历史锚点不同。"
              : "仅会话证据"}
            ；不会执行来源任务。
          </p>
          {!sideId && (
            <label>
              文件访问范围{" "}
              <Select
                value={workspaceAccess}
                onValueChange={(value) => {
                  if (value !== "none" && value !== "readOnly") return;
                  safeWritePreference(workspaceAccessKey, value);
                  setWorkspaceAccess(value);
                }}
                disabled={busy || !!pendingId}
              >
                <SelectTrigger aria-label={t("common.sideChat.workspaceAccess")}>
                  <SelectValue>
                    {workspaceAccess === "readOnly"
                      ? workspaceReadAvailable
                        ? t("common.sideChat.workspaceReadOnly")
                        : t("common.sideChat.workspaceReadOnlyUnavailable")
                      : t("common.sideChat.evidenceOnly")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(workspaceReadAvailable || workspaceAccess === "readOnly") && (
                    <SelectItem value="readOnly" disabled={!workspaceReadAvailable}>
                      {workspaceReadAvailable
                        ? t("common.sideChat.workspaceReadOnly")
                        : t("common.sideChat.workspaceReadOnlyUnavailable")}
                    </SelectItem>
                  )}
                  <SelectItem value="none">{t("common.sideChat.evidenceOnly")}</SelectItem>
                </SelectContent>
              </Select>
            </label>
          )}
          {!sideId && !workspaceReadAvailable && (
            <p className="text-foreground-subtle">
              当前 Core 未提供经过验证的工作区只读能力；可使用仅会话证据。
            </p>
          )}
          {validSide && (
            <p className="text-foreground-subtle">
              冻结锚点：{side.conversation.origin?.boundary} ·{" "}
              {side.conversation.origin?.sourceTurnId || "空历史"}
            </p>
          )}
          {validSide && side.conversation.selection && (
            <blockquote className="notice">
              {side.conversation.selection.verified ? "已验证来源片段" : "用户引文，来源未确认"}：
              {side.conversation.selection.text}
            </blockquote>
          )}
          {validSide && (
            <div className="utility-actions">
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => void loadEvidence()}
                disabled={evidenceBusy}
              >
                查看冻结证据
              </Button>
            </div>
          )}
          {validSide && evidenceOpen && (
            <section aria-label="冻结证据" className="side-evidence">
              <p>快照 {side.conversation.referenceSnapshot?.snapshotId}；仅显示已加载的证据。</p>
              {evidenceLocateNotice && (
                <p role="status" className="notice" data-testid="side-evidence-locate-status">
                  {evidenceLocateNotice}
                </p>
              )}
              {evidence.map((row, index) => (
                <article key={`${row.evidenceRef}:${row.range?.startUtf8 ?? 0}:${index}`}>
                  <small>
                    轮次 {row.sourceTurnId} · 项 {row.sourceItemId} · {row.sourceTurnStatus}
                  </small>
                  <pre>{row.text}</pre>
                  {row.range && row.range.endUtf8 < row.range.totalBytes && (
                    <small>
                      片段 {row.range.startUtf8}–{row.range.endUtf8} / {row.range.totalBytes} 字节
                    </small>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    onClick={() => void locateSourceEvidence(row.sourceTurnId, row.sourceItemId)}
                  >
                    在来源定位
                  </Button>
                </article>
              ))}
              {evidenceCursor && (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  disabled={evidenceBusy}
                  onClick={() => void loadEvidence(evidenceCursor)}
                >
                  继续加载证据
                </Button>
              )}
            </section>
          )}
          {sideId && side && !validSide && <p role="alert">{t("chat.side.ownerMismatch")}</p>}
          {validSide && side.desktop?.archived && (
            <p role="status">这段讨论已归档；请在相关讨论中显式恢复后继续。</p>
          )}
        </section>
      </div>
      <div className="side-chat-transcript">
        {!sideId && (
          <div className="side-chat-empty">
            <SideChatIcon size={30} />
            <h2>岔开一个问题，主聊天留在原处。</h2>
            <small>讨论会保留，可从相关讨论中恢复。</small>
          </div>
        )}
        {validSide && (
          <Messages
            key={`${owner}:${sideId}`}
            {...({
              project,
              thread: side,
              action,
              dark,
              reserveResponseSpace: false,
              onLink: () => setError("侧边聊天不提供链接预览；可复制链接后从主会话打开。"),
              onFile: () =>
                setError(
                  side.conversation.policy?.workspaceAccess === "readOnly"
                    ? "侧边聊天的模型可只读查询当前工作区；请在问题中指定文件路径。"
                    : "此侧边聊天仅能读取冻结会话证据。",
                ),
              onReview: () => {},
              readTurnReview: async () => ({}),
              responseActions: (answer: Data) => (
                <span className="inline-flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="sm"
                    onClick={() => prepareBringBack(answer.text, true)}
                  >
                    带回整条回复
                  </Button>
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="sm"
                    onClick={() => prepareBringBack(answer.text, false)}
                  >
                    带回选中文字
                  </Button>
                </span>
              ),
              transcriptHandleRef: sideTranscriptHandleRef,
            } as ComponentProps<typeof Messages> & {
              transcriptHandleRef: RefObject<VirtualTranscriptHandle | null>;
            })}
          />
        )}
      </div>
      <div className="side-chat-feedback">
        {bringPreview && (
          <section aria-label="带回预览" className="side-evidence">
            <p>
              来源 Side：{side?.preview || sideId}；{sourceStatus}。请核对或编辑将插入的文字。
            </p>
            {bringPreview.stale && <p role="status">{t("chat.side.staleSource")}</p>}
            <Textarea
              variant="default"
              className="min-h-25 max-h-120"
              aria-label="编辑带回文字"
              value={bringPreview.text}
              onChange={(event) => setBringPreview({ ...bringPreview, text: event.target.value })}
            />
            <div className="utility-actions">
              <Button variant="outline" size="sm" type="button" onClick={confirmBringBack}>
                确认插入主草稿
              </Button>
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => {
                  if (!navigator.clipboard?.writeText) {
                    setBringResult("无法自动复制，请手动选择预览文字。");
                    return;
                  }
                  void navigator.clipboard.writeText(bringPreview.text).then(
                    () => setBringResult("已复制带回文字。"),
                    () => setBringResult("复制失败，请手动选择预览文字。"),
                  );
                }}
              >
                复制文字
              </Button>
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => {
                  setBringPreview(null);
                  setBringResult("");
                }}
              >
                取消
              </Button>
            </div>
          </section>
        )}
        <FeedbackNotice layout="stacked" {...feedbackProps(t, undefined, bringResult)} />
        <FeedbackNotice layout="stacked" {...feedbackProps(t, error, undefined)} />
        {restoreState === "error" && (
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={!platformReads?.readWatched && !project.state?.connected}
            onClick={() => {
              if (restore.retry()) {
                setError("");
                setRestoreState("idle");
              }
            }}
          >
            {t("chat.side.retryRestore")}
          </Button>
        )}
        {unsettled && !active && (
          <p role="status">
            提交结果尚未确认；不会自动重发。
            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => {
                void action("reconcile", {
                  projectId: project.id,
                  ...(activeUnknownConfigureId ? { requestId: activeUnknownConfigureId } : {}),
                }).catch((cause: Error) => setError(errorText(t, cause)));
              }}
            >
              核对受理状态
            </Button>
          </p>
        )}
        {pendingText && (
          <p role="status">
            {pendingText}{" "}
            <Button size="sm" variant="ghost" onClick={() => sending.current?.abort()}>
              {t("chat.side.cancelSend")}
            </Button>
          </p>
        )}
        {sideId && pendingId && !busy && (
          <Button
            variant="ghost"
            onClick={() =>
              void action("reconcile", { projectId: project.id, requestId: pendingId }).catch(
                (cause) => setError(errorText(t, cause)),
              )
            }
          >
            {t("chat.side.checkSend")}
          </Button>
        )}
        {!sideId && pendingId && (
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={() => void recover()}
            disabled={busy}
          >
            核对首问结果
          </Button>
        )}
      </div>
      <div className="composer-dock side-chat-composer" data-side-owner={owner}>
        <div className="composer-input-stack">
          <div ref={setMenuAnchor} className="composer-menu-anchor" />
          <ConversationComposer
            nextPrompt={nextPrompt}
            project={project}
            contextControl={
              <ContextMeter
                key={`${project.id}:${sideId ?? "draft"}`}
                project={project}
                thread={validSide ? side : undefined}
                action={action}
              />
            }
            modelConfig={config}
            fallbackModelConfig={!sideId ? project.configurations?.[source.id] : undefined}
            modelDisabled={
              editorDisabled ||
              !!active ||
              !!side?.persistedHistory ||
              !!side?.staleHistory ||
              (!!sideId && (executionBlocked || !config))
            }
            modelPending={configureBusy}
            onConfigureModel={(values) => configure(values)}
            workspacePath={project.root}
            taskId={sideId || null}
            triggerPanelContainer={menuAnchor}
            inputApiRef={api}
            inputTestId="side-chat-input"
            submitTestId="side-chat-send"
            initialValue={text}
            topContent={
              selection && !sideId ? (
                <section
                  data-testid="side-selection-quote"
                  aria-label={t("chat.selection.quote")}
                  className="flex items-start gap-inline rounded-inset border border-border bg-background p-2 text-ui-sm"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-foreground-subtle">
                      {t(
                        selection.kind === "itemRange"
                          ? "chat.selection.persisted"
                          : "chat.selection.unverified",
                      )}
                    </p>
                    <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap break-words">
                      {selectionPreview || (selection.kind === "userQuote" ? selection.text : "")}
                    </blockquote>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("chat.selection.remove")}
                    disabled={editorDisabled}
                    onClick={() => {
                      safeRemoveItem(selectionKey);
                      safeRemoveItem(previewKey);
                      safeRemoveItem(anchorKey);
                      setSelection(null);
                      setSelectionPreview("");
                      setAnchor(null);
                      api.current?.focus();
                    }}
                  >
                    <CloseIcon />
                  </Button>
                </section>
              ) : undefined
            }
            pluginMentionCatalog={plugins.catalog}
            composerCatalog={{ entries: [], refresh: () => {} }}
            placeholder={t("chat.composer.placeholder")}
            disabled={editorDisabled}
            submitPending={configureBusy}
            submitDisabled={disabled || !!active || (!text.trim() && !selection)}
            hasDraftContent={!!selection && !sideId}
            allowSubmitWhenEmpty={!!selection && !sideId}
            submitting={busy}
            submitLabel="发送"
            enterSubmits={prefs.sendShortcut === "enter"}
            enableMentionPanel={false}
            onChange={(value) => {
              setText(value);
              safeWritePreference(draftKey, value);
            }}
            onSubmit={(value) => {
              void submit(value);
              return false;
            }}
            onCancel={active ? stop : undefined}
            promptHistory={(Array.isArray(side?.turns) ? side.turns : []).flatMap((turn: Data) =>
              (Array.isArray(turn.items) ? turn.items : [])
                .filter((item: Data) => item.type === "userMessage")
                .map((item: Data) =>
                  (Array.isArray(item.content) ? item.content : [])
                    .filter((part: Data) => part.type === "text")
                    .map((part: Data) => part.text)
                    .join("\n"),
                ),
            )}
            submitControl={
              active && !text.trim() ? (
                <ComposerActionButton
                  type="button"
                  variant="secondary"
                  size="icon"
                  mode="stop"
                  aria-label={t("chat.side.stop")}
                  disabled={executionBlocked}
                  onClick={stop}
                >
                  <StopIcon className="size-4" />
                </ComposerActionButton>
              ) : undefined
            }
          />
        </div>
      </div>
    </>
  );
}
