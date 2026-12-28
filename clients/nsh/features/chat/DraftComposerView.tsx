import { useLayerEntry } from "../../ui-kit/layerStack";
import { composerSuggestions } from "./composer/suggestions";
import { statusText, tr } from "../../shared/i18n";
import { SessionBridge } from "areal-nsh-native";
import { Text, View, cleanup, colorScheme, effect, signal, untracked, type InputRef, type ViewRef } from "nsh";
import { windowState } from "nsh/desktop";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon } from "nsh-icon";
import { ArrowUp, Folder, GitFork, Laptop, Settings } from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Spinner,
} from "nsh-longbridge";
import {
  BREAKPOINTS,
  calmNoticeColors,
  composerSurfaceColors,
  iconClassFor,
  transcriptHorizontalPadding,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  ComposerEffortPopoverPanel,
  ComposerEffortTrigger,
  ComposerModeChips,
  ComposerModeMenuPanel,
  ComposerModeMenuTrigger,
  composerSubmitKeys,
  ComposerModelPopoverPanel,
  ComposerModelTrigger,
  ComposerPermissionPanel,
  ComposerPermissionTrigger,
  ContextMeterTrigger,
  type CatalogLoadState,
} from "./ComposerControls";
import { ComposerCandidateMenu, ComposerChipStrip } from "./ComposerTriggerMenu";
import { WorktreeStarterPanel } from "./WorktreeStarterPopover";
import {
  expand,
  loadCatalog,
  modelAvailable,
  modelGroups,
  paste,
  permissionMenu,
  triggerAt,
  type Candidate,
  type Catalog,
  type Effort,
  type ModelOption,
  type Project,
} from "./composer/catalog";
import { enterAction, Preferences } from "./composer/controller";
import { DraftComposer, type DraftHandoffPayload } from "./composer/draft";
import {
  MAX_ATTACHMENTS,
  catalogSupportsGoals,
  MAX_ATTACHMENT_BYTES,
  pastedImageToUpload,
  composeFinalMessageText,
  computeModeRestrictions,
  createPastedBlockId,
  detectMiddlePaste,
  replaceTriggerRange,
  worktreePhaseMeta,
  type PastedBlock,
  type SelectedReferenceChip,
} from "./composer/uiHelpers";
import type { SkillDraftBinding } from "../settings/settingsController";
import type { Permission, ShellHostAdapter, Upload } from "./types";

export type DraftComposerObserver = {
  onControllerReady?: (controller: DraftComposer, refresh: () => void) => void;
};

export type PreservedDraftHandoff = string | DraftHandoffPayload;

export type DraftComposerViewProps = {
  host: ShellHostAdapter;
  project: Project;
  currentGeneration?: () => string | null;
  projectName: string;
  sourceRoot: string;
  projectThreads?: { threadId: string; title: string }[];
  onCreated: (
    target: { projectId: string; threadId: string },
    preservedDraft: PreservedDraftHandoff | undefined,
    isCurrent: () => boolean,
  ) => boolean | void | Promise<boolean | void>;
  onCancel?: () => void;
  modelsCatalogRevision?: () => number;
  onOpenModelsSettings?: () => void;
  onOpenWorktreeSettings?: () => void;
  existingDraft?: DraftComposer;
  initialSubmission?: { catalog: Catalog; completion: Promise<boolean> };
  initialText?: string;
  initialSkillBinding?: SkillDraftBinding;
  initialWorktreeOpen?: boolean;
  observer?: DraftComposerObserver;
};

/**
 * 新建对话草稿页（1:1 对齐 Electron DraftComposer + WorktreeStarter）：
 * - 接入 Stage A `DraftComposer` / `WorktreeStarter`，卸载/切换时自动 `dispose()`；
 * - 发首条消息前可自由配置模型/强度/Fast/权限/Plan/Goal/附件/Worktree；
 * - 严格遵守 `phase === "created"`（保留草稿跳转已建线程、绝不重建）与
 *   `phase === "unknown"`（仅 `check()` 核对、绝不自动重发正文）纪律。
 */
export function DraftComposerView(props: DraftComposerViewProps) {
  const ctrl = props.existingDraft ?? new DraftComposer(props.host, props.project, props.sourceRoot);
  const seedText = props.initialSkillBinding?.text ?? props.initialText;
  if (seedText && !ctrl.draft.text && ctrl.phase === "editing") {
    ctrl.change({ text: seedText });
  }
  const initialChips: SelectedReferenceChip[] = props.initialSkillBinding
    ? [
        {
          key: `skill:${props.initialSkillBinding.skill.id}:${props.initialSkillBinding.skill.revision}`,
          kind: "skill",
          id: props.initialSkillBinding.skill.id,
          label: props.initialSkillBinding.skill.name,
          revision: props.initialSkillBinding.skill.revision,
          source: props.initialSkillBinding.skill.source,
          description: props.initialSkillBinding.skill.description,
        },
      ]
    : [];
  const prefs = new Preferences();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);
  props.observer?.onControllerReady?.(ctrl, bump);
  const catalogState = signal<CatalogLoadState>({ kind: "idle" });
  const error = signal("");
  const worktreeLoading = signal(false);
  const worktreeError = signal("");
  const openOverlay = signal<"none" | "model" | "effort" | "permission" | "mode" | "worktree">(
    props.initialWorktreeOpen ? "worktree" : "none",
  );
  // 整张输入卡是弹层的安全边界，底栏按钮的位置会随行数与换行变化。
  const cardWidth = signal(0);
  const cardAnchor = signal<ViewRef | undefined>(undefined);
  const modelAnchor = signal<ViewRef | undefined>(undefined);
  const bindCard = (node: ViewRef | undefined) => {
    queueMicrotask(() => {
      if (!disposed && cardAnchor() !== node) cardAnchor.set(node);
    });
  };
  const sendShortcut = signal<"enter" | "modifier">("enter");
  const isComposing = signal(false);
  const picking = signal(false);
  const checking = signal(false);

  // `/` · `$` · `@` 触发与候选状态
  const cursorPos = signal(ctrl.draft.text.length);
  const dismissedTrigger = signal<string | null>(null);
  const composerFocused = signal(false);
  const chips = signal<SelectedReferenceChip[]>(initialChips);
  const pastedBlocks = signal<PastedBlock[]>(ctrl.draft.pastedBlocks ?? []);
  let inputRef: InputRef | undefined;
  let disposed = false;
  useLayerEntry({
    kind: "popover",
    open: () => openOverlay() !== "none" && openOverlay() !== "worktree",
    onDismiss: () => openOverlay.set("none"),
    restoreFocus: () => inputRef?.focus(),
  });
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  let pollingProgress = false;

  const stopProgressPoll = () => {
    if (progressTimer !== undefined) {
      clearInterval(progressTimer);
      progressTimer = undefined;
    }
  };

  const ensureWorktreeProgressPolling = () => {
    const reqId = ctrl.tree.requestId;
    const state = ctrl.tree.record?.state;
    const terminal =
      !reqId ||
      Boolean(ctrl.created) ||
      (state !== undefined && ["ready", "cancelled", "failed"].includes(state));
    if (terminal) {
      stopProgressPoll();
      return;
    }
    if (progressTimer !== undefined) return;
    progressTimer = setInterval(() => {
      if (disposed || pollingProgress) return;
      const curState = ctrl.tree.record?.state;
      if (
        !ctrl.tree.requestId ||
        ctrl.created ||
        (curState !== undefined && ["ready", "cancelled", "failed"].includes(curState))
      ) {
        stopProgressPoll();
        return;
      }
      pollingProgress = true;
      void ctrl.tree
        .progress()
        .then(() => {
          if (!disposed) bump();
        })
        .catch((e) => {
          if (!disposed) worktreeError.set(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          pollingProgress = false;
        });
    }, 500);
  };

  const handoffCreatedThread = async (
    target: { projectId: string; threadId: string },
    preserveDraft: boolean,
  ) => {
    const base = preserveDraft ? ctrl.pendingHandoff() : undefined;
    const textWithChips = preserveDraft
      ? composeFinalMessageText(base?.text ?? ctrl.draft.text, [], chips())
      : "";
    const hasRichPayload = Boolean(
      base &&
        ((base.pastedBlocks?.length ?? 0) > 0 ||
          (base.files?.length ?? 0) > 0 ||
          (base.attachments?.length ?? 0) > 0),
    );
    const preserved: PreservedDraftHandoff | undefined = preserveDraft
      ? hasRichPayload
        ? {
            text: textWithChips,
            ...(base?.pastedBlocks ? { pastedBlocks: base.pastedBlocks } : {}),
            ...(base?.files ? { files: base.files } : {}),
            ...(base?.attachments ? { attachments: base.attachments } : {}),
          }
        : textWithChips || undefined
      : undefined;
    try {
      const ok = await ctrl.handoff((isCurrent) => props.onCreated(target, preserved, isCurrent));
      if (!disposed && ok) {
        pastedBlocks.set([]);
        chips.set([]);
      }
    } catch (e) {
      if (!disposed) error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) bump();
    }
  };

  const tryClaimCompletedSent = () => {
    if (!disposed && ctrl.canHandoff && ctrl.phase === "sent" && ctrl.created) {
      void handoffCreatedThread(ctrl.created, false);
    }
  };

  const unsubscribeCtrl = ctrl.subscribe(() => {
    if (disposed) return;
    pastedBlocks.set(ctrl.draft.pastedBlocks ?? []);
    ensureWorktreeProgressPolling();
    bump();
    tryClaimCompletedSent();
  });
  ensureWorktreeProgressPolling();
  // 若旧视图在首发在途时卸载、随后首发完成，重挂载新视图通过微任务认领完成态并跳转，避免卡死新建入口。
  if (ctrl.phase === "sent" && ctrl.created) {
    queueMicrotask(() => tryClaimCompletedSent());
  }

  const currentCatalog = (): Catalog | null => {
    const s = catalogState();
    return s.kind === "ready" ? s.catalog : null;
  };

  const sendBlock = () => {
    const cat = currentCatalog();
    if (catalogState().kind === "error") return tr("Could not load model catalog");
    if (!cat) return tr("Model catalog is still loading. Wait for catalog ready or retry.");
    const { model, permission, tier, effort } = ctrl.draft;
    const option = model && modelGroups(cat).get(model.providerId)?.find(m => m.modelId === model.modelId);
    if (cat.projectId !== ctrl.project.projectId || cat.serviceGeneration !== ctrl.project.serviceGeneration ||
        (props.currentGeneration && props.currentGeneration() !== cat.serviceGeneration) ||
        !option?.available || (tier === "fast" && !option.fast) || (effort && !option.efforts.includes(effort)))
      return tr("Select an available model before sending.");
    if (!permissionMenu(cat.features).choices.some(p => p.id === permission && !p.disabled))
      return tr("Choose an available permission preset before sending.");
    return "";
  };

  let catalogRequest = 0;
  let restoredPermission = !!props.initialSubmission;
  const refreshCatalog = async () => {
    if (disposed || !props.host.composerModels) return;
    const request = ++catalogRequest;
    catalogState.set({ kind: "loading" });
    try {
      const cat = await loadCatalog(props.host, ctrl.project);
      if (disposed || request !== catalogRequest) return;
      catalogState.set({ kind: "ready", catalog: cat });
      // 默认选中首个可用模型（若用户尚未显式选择，或原模型在刷新后不可用）
      const existingModel = ctrl.draft.model;
      const existingStillOk = existingModel
        ? cat.models.some(
            (m) =>
              m.providerId === existingModel.providerId &&
              m.modelId === existingModel.modelId &&
              modelAvailable(m),
          )
        : false;
      if (!existingModel || !existingStillOk) {
        const lastModel = cat.lastAcceptedModel?.model;
        const preferred =
          (lastModel &&
            cat.models.find(
              (m) => m.providerId === lastModel.providerId && m.modelId === lastModel.modelId && modelAvailable(m),
            )) ||
          cat.models.find(modelAvailable);
        if (preferred && preferred.providerId && preferred.modelId) {
          ctrl.change({
            model: { providerId: preferred.providerId, modelId: preferred.modelId },
          });
          bump();
        }
      }
      // 读取持久化权限偏好（仅在当前能力允许时恢复 fullAccess）
      if (restoredPermission) return;
      const savedPerm = await prefs.load("permission");
      if (!disposed && request === catalogRequest) {
        restoredPermission = true;
        const menu = permissionMenu(cat.features);
        const usable = menu.choices.find((c) => c.id === savedPerm && !c.disabled);
        if (usable && ctrl.draft.permission !== usable.id) {
          ctrl.change({ permission: usable.id });
          bump();
        }
      }
    } catch (e) {
      if (!disposed && request === catalogRequest) {
        catalogState.set({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  let lastModelsCatalogRev = props.modelsCatalogRevision?.() ?? 0;
  effect(() => {
    const rev = props.modelsCatalogRevision?.() ?? 0;
    if (rev !== lastModelsCatalogRev) {
      lastModelsCatalogRev = rev;
      untracked(() => {
        void refreshCatalog();
      });
    }
  });

  const loadWorktreeOptions = async () => {
    if (disposed || worktreeLoading()) return;
    worktreeLoading.set(true);
    worktreeError.set("");
    try {
      await ctrl.tree.load();
    } catch (e) {
      if (!disposed) worktreeError.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) {
        worktreeLoading.set(false);
        bump();
      }
    }
  };

  // 不重挂载输入框。未决创建结算后再次检查，以免错过锁定期间的换代。
  effect(() => {
    const generation = props.currentGeneration?.();
    if (!generation) return;
    tick();
    if (ctrl.rebindGeneration(generation)) untracked(() => void refreshCatalog());
  });
  // 工作台在用户按下发送时已启动首发。重挂载只订阅共享控制器，不重放操作。
  if (props.initialSubmission) {
    catalogState.set({ kind: "ready", catalog: props.initialSubmission.catalog });
    void props.initialSubmission.completion.then(ok => {
      if (!disposed && !ok) {
        error.set(ctrl.phase === "unknown" ? tr("Previous creation status is unconfirmed. Use Check status before retrying.") : tr("New conversation unavailable"));
        bump();
      }
    });
  } else void refreshCatalog();
  cleanup(prefs.watchSendShortcut(
    (value) => sendShortcut.set(value),
    (e) => error.set(e instanceof Error ? e.message : String(e)),
  ));
  if (props.initialWorktreeOpen) {
    void loadWorktreeOptions();
  }

  cleanup(() => {
    disposed = true;
    stopProgressPoll();
    unsubscribeCtrl();
    ctrl.dispose();
  });

  const activeTrigger = () => {
    if (openOverlay() !== "none" || isComposing()) return;
    void tick();
    const trig = triggerAt(ctrl.draft.text, cursorPos());
    if (!trig) return undefined;
    const sig = `${trig.symbol}:${trig.start}:${trig.query}`;
    if (dismissedTrigger() === sig) return undefined;
    return trig;
  };

  const dismissSuggestions = () => {
    const trig = activeTrigger();
    if (trig) dismissedTrigger.set(`${trig.symbol}:${trig.start}:${trig.query}`);
  };
  const suggestions = composerSuggestions({
    trigger: activeTrigger,
    menuOpen: () => openOverlay() === "mode",
    target: () => ({ host: props.host, project: { ...props.project, serviceGeneration: props.currentGeneration?.() ?? props.project.serviceGeneration } }),
    threads: () => props.projectThreads ?? [],
    focused: composerFocused,
    accept: item => handleSelectCandidate(item),
    dismiss: dismissSuggestions,
  });
  const selectionChanged = ({ start, end }: { start: number; end: number }) => {
    if (start !== end) return dismissSuggestions();
    if (cursorPos() !== end) {
      cursorPos.set(end);
      suggestions.index.set(0);
      dismissedTrigger.set(null);
    }
  };

  const updateDraftText = (next: string, nextCursor?: number) => {
    const prev = ctrl.draft.text;
    // 检测一次性长文本粘贴（>200 字或 >=5 行）并仅折叠粘贴段，保留前后文并同步至 ctrl.draft.pastedBlocks。
    const detected = detectMiddlePaste(prev, next);
    if (detected) {
      const parsed = paste(detected.inserted);
      if (parsed.kind === "pasted-text") {
        const nextBlocks: PastedBlock[] = [
          ...pastedBlocks(),
          { kind: "pasted-text", text: parsed.text, id: createPastedBlockId() },
        ];
        pastedBlocks.set(nextBlocks);
        ctrl.change({ text: detected.kept, pastedBlocks: nextBlocks });
        cursorPos.set(detected.cursor);
        bump();
        return;
      }
    }
    ctrl.change({ text: next });
    const pos = nextCursor ?? next.length;
    cursorPos.set(pos);
    dismissedTrigger.set(null);
    suggestions.index.set(0);
    bump();


  };

  const handleSelectCandidate = (item: Candidate, insert = false) => {
    const trig = insert ? { symbol: "/", start: cursorPos(), end: cursorPos(), query: "" } : activeTrigger();
    if (!trig) return;
    queueMicrotask(() => {
      if (disposed) return;
      inputRef?.focus();
      inputRef?.setSelection(cursorPos());
    });
    if (item.kind === "command") {
      if (item.id === "files") {
        const replaced = replaceTriggerRange(ctrl.draft.text, trig, "@");
        ctrl.change({ text: replaced.text });
        cursorPos.set(replaced.cursor);
        bump();
        return;
      }
      const replaced = replaceTriggerRange(ctrl.draft.text, trig, "");
      ctrl.change({ text: replaced.text });
      cursorPos.set(replaced.cursor);
      if (item.id === "plan") ctrl.change({ plan: !ctrl.draft.plan, goal: false });
      if (item.id === "goal") ctrl.change({ goal: !ctrl.draft.goal, plan: false });
      if (item.id === "upload") void handlePickFiles();
      bump();
      return;
    }
    const prefix = item.kind === "skill" ? "$" : "@";
    const replaced = replaceTriggerRange(ctrl.draft.text, trig, `${prefix}${item.label} `);
    ctrl.change({ text: replaced.text });
    cursorPos.set(replaced.cursor);
    const chipKey = `${item.kind}:${item.id}`;
    if (!chips().some((c) => c.key === chipKey)) {
      chips.set([
        ...chips(),
        {
          key: chipKey,
          kind: item.kind,
          id: item.id,
          label: item.label,
          revision: item.revision,
        },
      ]);
    }
    bump();
  };

  const handlePickFiles = async () => {
    if (picking() || ctrl.phase === "creating" || ctrl.phase === "sending") return;
    picking.set(true);
    error.set("");
    try {
      const raw = await SessionBridge.pickUploads();
      if (!raw || disposed) return;
      const files: Upload[] = JSON.parse(raw);
      const existingCount = (ctrl.draft.files?.length ?? 0) + (ctrl.draft.attachments?.length ?? 0);
      if (existingCount + files.length > MAX_ATTACHMENTS) throw Error(tr("Select up to 16 files"));
      const next = [...(ctrl.draft.files ?? []), ...files];
      ctrl.change({ files: next });
      bump();
    } catch (e) {
      if (!disposed) error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) picking.set(false);
    }
  };

  const handlePasteClipboardImage = async (img: File) => {
    if (picking() || ctrl.phase === "creating" || ctrl.phase === "sending") return;
    error.set("");
    try {
      const existingCount = (ctrl.draft.files?.length ?? 0) + (ctrl.draft.attachments?.length ?? 0);
      if (existingCount >= MAX_ATTACHMENTS) {
        error.set(tr("Select up to 16 files"));
        return;
      }
      const upload = await pastedImageToUpload(img);
      if (disposed) return;
      ctrl.change({ files: [...(ctrl.draft.files ?? []), upload] });
      bump();
    } catch (e) {
      if (!disposed) error.set(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSubmit = async () => {
    if (disposed || isComposing() || checking()) return;
    if (
      ctrl.phase === "unknown" ||
      ctrl.submissions.pending ||
      ctrl.hasPendingFirstSend ||
      ctrl.hasPendingWorktreeCancel
    ) {
      error.set(tr("Previous creation status is unconfirmed. Use Check status before retrying."));
      return;
    }
    if (ctrl.phase === "sent" && ctrl.created) {
      void handoffCreatedThread(ctrl.created, false);
      return;
    }
    if (ctrl.phase === "created" && ctrl.created) {
      void handoffCreatedThread(ctrl.created, true);
      return;
    }
    const cat = currentCatalog();
    const blocked = sendBlock();
    if (!cat || blocked) {
      error.set(blocked);
      return;
    }
    // 绝不把 pastedBlocks 写回 ctrl.draft.text，保持块与正文独立，失败重试不二次拼入。
    if (chips().length > 0) {
      const textWithRefs = composeFinalMessageText(ctrl.draft.text, [], chips());
      if (textWithRefs !== ctrl.draft.text) {
        ctrl.change({ text: textWithRefs });
      }
    }
    error.set("");
    bump();
    try {
      const res = await ctrl.submit(cat);
      if (disposed) return;
      bump();
      if (ctrl.phase === "created" && ctrl.created && !res) {
        // 草稿在创建或首发期间变更：完整移交正文与折叠粘贴块到已建线程，绝不再建一次。
        void handoffCreatedThread(ctrl.created, true);
      }
    } catch (e) {
      if (!disposed) {
        error.set(e instanceof Error ? e.message : String(e));
        bump();
      }
    }
  };

  const handleCheck = async () => {
    if (disposed || checking()) return;
    checking.set(true);
    error.set("");
    try {
      await ctrl.check();
      if (disposed) return;
      bump();
    } catch (e) {
      if (!disposed) {
        error.set(e instanceof Error ? e.message : String(e));
        bump();
      }
    } finally {
      if (!disposed) {
        checking.set(false);
        bump();
      }
    }
  };

  const handleCheckWorktreeCancel = async () => {
    worktreeError.set("");
    try {
      await ctrl.check();
    } catch (e) {
      worktreeError.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) bump();
    }
  };

  const handleCancelWorktree = async () => {
    worktreeError.set("");
    try {
      await ctrl.cancel();
    } catch (e) {
      worktreeError.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) bump();
    }
  };

  const handleRefreshWorktreeProgress = async () => {
    worktreeError.set("");
    try {
      await ctrl.tree.progress();
    } catch (e) {
      worktreeError.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) bump();
    }
  };

  const handleFallback = () => {
    worktreeError.set("");
    try {
      ctrl.fallback();
    } catch (e) {
      worktreeError.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) bump();
    }
  };

  const horizontalPadding = () =>
    transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120);

  const submitKeys = composerSubmitKeys((modified) => {
    if (suggestions.press("Enter")) return;
    const action = enterAction(
      { key: "Enter", metaKey: modified, isComposing: isComposing() },
      sendShortcut(),
    );
    if (action === "send") {
      void handleSubmit();
    }
  });

  return (
    <View
      testID="draft.composer.view"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
        justifyContent: "space-between",
      }}
    >
      {/* 居中欢迎与项目上下文头部 */}
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          gap: tokens.spacing.sm,
        }}
      >
        {() => {
          void tick();
          const scheme = colorScheme();
          const palette = surfacePalette(scheme);
          return (
            <View style={{ width: "100%", maxWidth: BREAKPOINTS.chatTrackWidth, gap: 6 }}>
              <View style={{ alignItems: "center" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text
                    style={{
                      fontSize: 26,
                      fontWeight: "500",
                      color: palette.text,
                    }}
                  >
                    {tr("What should we build in {0} ?", props.projectName)}
                  </Text>
                </View>
              </View>
            </View>
          );
        }}
      </View>

      {/* 底部居中输入卡与弹层栈 */}
      <View
        style={{
          width: "100%",
          maxWidth: BREAKPOINTS.chatTrackWidth,
          alignSelf: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          paddingTop: 6,
          paddingBottom: 20,
          gap: tokens.spacing.sm,
        }}
      >
        {() => {
          void tick();
          const err = error();
          const phase = ctrl.phase;
          const pending = ctrl.submissions.pending;
          const dismissible = phase === "unknown" && pending?.method === "session.create" &&
            !pending.worktree && !pending.sending && !ctrl.created && !ctrl.hasPendingWorktreeCancel;
          const blocked = phase === "editing" || phase === "failed" ? sendBlock() : "";
          const scheme = colorScheme();
          return (
            <View style={{ gap: tokens.spacing.xs }}>
              {blocked && !err && catalogState().kind === "error" ? (
                <Text testID="draft.sendBlock" style={{ color: surfacePalette(scheme).muted, fontSize: tokens.typography.meta }}>
                  {blocked}
                </Text>
              ) : null}
              {err ? (
                <Alert variant="destructive" testID="draft.error">
                  <AlertTitle>{tr("Creation notice")}</AlertTitle>
                  <AlertDescription>{statusText(err)}</AlertDescription>
                  <AlertAction>
                    <Button variant="ghost" size="xs" onPress={() => error.set("")}>
                      {tr("Dismiss")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {phase !== "creating" &&
              phase !== "sending" &&
              (phase === "unknown" ||
                Boolean(ctrl.submissions.pending && !ctrl.submissions.pending.sending) ||
                ctrl.hasPendingFirstSend ||
                ctrl.hasPendingWorktreeCancel) ? (
                <Alert variant="warning" testID="draft.phase.unknown">
                  <AlertTitle>{tr("Creation status unconfirmed")}</AlertTitle>
                  <AlertDescription>
                    {dismissible ? tr("The original request may still succeed. Dismissing keeps your draft and does not resend it.") : tr("Your draft is preserved and will not be re-submitted automatically. Check the original request status first.")}
                  </AlertDescription>
                  <AlertAction>
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      {dismissible ? (
                        <Button testID="draft.dismissCreate" variant="ghost" size="xs" disabled={checking()}
                          onPress={() => { ctrl.dismissCreation(pending.commandId); error.set(""); bump(); }}>
                          {tr("Dismiss & retry")}
                        </Button>
                      ) : null}
                      <Button
                        variant="outline"
                        size="xs"
                        testID="draft.checkStatus"
                        disabled={checking()}
                        onPress={() => void handleCheck()}
                      >
                        {checking() ? tr("Checking…") : tr("Check status")}
                      </Button>
                    </View>
                  </AlertAction>
                </Alert>
              ) : null}

              {phase === "sent" &&
              ctrl.created &&
              !ctrl.hasPendingFirstSend &&
              !ctrl.submissions.pending ? (
                <Alert variant="info" testID="draft.phase.sent">
                  <AlertTitle>{tr("First message sent")}</AlertTitle>
                  <AlertDescription>
                    {tr("Thread")} {tr("is ready. Open it to continue the conversation.")}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="default"
                      size="xs"
                      testID="draft.openSent"
                      onPress={() => {
                        if (ctrl.created) {
                          void handoffCreatedThread(ctrl.created, false);
                        }
                      }}
                    >
                      {tr("Open conversation")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {phase === "created" &&
              ctrl.created &&
              !ctrl.hasPendingFirstSend &&
              !ctrl.submissions.pending ? (
                <Alert variant="info" testID="draft.phase.created">
                  <AlertTitle>{tr("Conversation created")}</AlertTitle>
                  <AlertDescription>
                    {tr("Thread")} {tr("already exists. Open it with your preserved draft instead of creating another thread.")}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="default"
                      size="xs"
                      testID="draft.openCreated"
                      disabled={!ctrl.canHandoff || picking()}
                      onPress={() => {
                        if (ctrl.created) {
                          void handoffCreatedThread(ctrl.created, true);
                        }
                      }}
                    >
                      {tr("Open created thread")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {phase === "creating" || phase === "sending" ? (
                <View
                  testID="draft.phase.busy"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: tokens.spacing.sm,
                    padding: tokens.spacing.sm,
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: calmNoticeColors(scheme).border,
                    backgroundColor: calmNoticeColors(scheme).bg,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Spinner size="sm" />
                    <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(scheme).text }}>
                      {phase === "creating"
                        ? ctrl.tree.selection
                          ? tr("Preparing worktree and creating conversation…")
                          : tr("Creating conversation…")
                        : tr("Uploading attachments and sending first message…")}
                    </Text>
                  </View>
                  {ctrl.tree.requestId && !ctrl.created ? (
                    <Button
                      variant="outline"
                      size="xs"
                      testID="draft.busy.cancelWorktree"
                      onPress={() => void handleCancelWorktree()}
                    >
                      {tr("Cancel")}
                    </Button>
                  ) : null}
                </View>
              ) : null}

              {(phase === "cancelled" || phase === "failed") &&
              !ctrl.created &&
              !ctrl.submissions.pending &&
              !ctrl.hasPendingWorktreeCancel &&
              ctrl.tree.requestId ? (
                <Alert variant="warning" testID="draft.phase.fallback">
                  <AlertTitle>
                    {phase === "cancelled" ? tr("Worktree creation cancelled") : tr("Worktree creation failed")}
                  </AlertTitle>
                  <AlertDescription>
                    {tr("You can fall back to the original project directory without losing your draft.")}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="draft.fallback"
                      onPress={handleFallback}
                    >
                      {tr("Fallback to project folder")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}
            </View>
          );
        }}

        {/* 候选面板（`/` · `$` · `@`） */}
        <ComposerCandidateMenu
          anchor={cardAnchor}
          width={cardWidth}
          trigger={activeTrigger}
          items={suggestions.items}
          activeIndex={suggestions.index}
          loading={suggestions.loading}
          truncated={suggestions.truncated}
          noFiles={suggestions.noFiles}
          errors={suggestions.errors}
          onRetry={suggestions.retry}
          onSelect={handleSelectCandidate}
          onClose={dismissSuggestions}
        />

        {/* 模型 / 推理强度 / 权限锚定浮层 + Worktree 弹层 */}
        <ComposerModelPopoverPanel
          open={() => openOverlay() === "model"}
          catalogState={catalogState}
          anchor={() => modelAnchor() ?? cardAnchor()}
          selection={() => {
            void tick();
            return {
              model: ctrl.draft.model,
              effort: ctrl.draft.effort ?? "default",
              tier: ctrl.draft.tier ?? "default",
              pending: ctrl.phase === "creating" || ctrl.phase === "sending",
            };
          }}
          onRetry={() => void refreshCatalog()}
          onSelect={(row: ModelOption, effort?: Effort | "default", tier?: "default" | "fast") => {
            ctrl.change({
              model: { providerId: row.providerId, modelId: row.modelId },
              effort: effort === "default" ? undefined : effort,
              tier: tier === "fast" ? "fast" : undefined,
            });
            bump();
          }}
          onOpenModelsSettings={props.onOpenModelsSettings}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerEffortPopoverPanel
          open={() => openOverlay() === "effort"}
          catalog={currentCatalog}
          anchor={cardAnchor}
          selection={() => {
            void tick();
            return {
              model: ctrl.draft.model,
              effort: ctrl.draft.effort ?? "default",
              tier: ctrl.draft.tier ?? "default",
              pending: ctrl.phase === "creating" || ctrl.phase === "sending",
            };
          }}
          onSelect={(row: ModelOption, effort: Effort | "default", tier?: "default" | "fast") => {
            ctrl.change({
              model: { providerId: row.providerId, modelId: row.modelId },
              effort: effort === "default" ? undefined : effort,
              tier: tier === "fast" ? "fast" : undefined,
            });
            bump();
          }}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerPermissionPanel
          open={() => openOverlay() === "permission"}
          anchor={cardAnchor}
          value={() => {
            void tick();
            return ctrl.draft.permission;
          }}
          menu={() => permissionMenu(currentCatalog()?.features)}
          capabilitiesPending={() => catalogState().kind === "loading" || catalogState().kind === "idle"}
          pending={() => {
            void tick();
            return ctrl.phase === "creating" || ctrl.phase === "sending";
          }}
          onSelect={(preset: Permission) => {
            ctrl.change({ permission: preset });
            void prefs.save("permission", preset).catch((e) => {
              if (!disposed) error.set(e instanceof Error ? e.message : String(e));
            });
            bump();
            openOverlay.set("none");
          }}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerModeMenuPanel
          width={cardWidth}
          draft
          entries={suggestions.items}
          choose={item => handleSelectCandidate(item, true)}
          open={() => openOverlay() === "mode"}
          anchor={cardAnchor}
          planActive={() => {
            void tick();
            return Boolean(ctrl.draft.plan);
          }}
          goalActive={() => {
            void tick();
            return Boolean(ctrl.draft.goal);
          }}
          restrictions={() => {
            void tick();
            return computeModeRestrictions({
              isPlanActive: Boolean(ctrl.draft.plan),
              hasAttachments: Boolean(
                (ctrl.draft.files?.length ?? 0) + (ctrl.draft.attachments?.length ?? 0) > 0,
              ),
              goalsSupported: catalogSupportsGoals(currentCatalog()),
              pendingLock: ctrl.phase === "unknown" || Boolean(ctrl.submissions.pending),
            });
          }}
          pending={() => {
            void tick();
            return ctrl.phase === "creating" || ctrl.phase === "sending";
          }}
          onTogglePlan={(next) => {
            ctrl.change({ plan: next, ...(next ? { goal: false } : {}) });
            bump();
          }}
          onToggleGoal={(next) => {
            ctrl.change({ goal: next, ...(next ? { plan: false } : {}) });
            bump();
          }}
          onClose={() => openOverlay.set("none")}
        />

        <WorktreeStarterPanel
          tree={ctrl.tree}
          tick={tick}
          state={() => {
            void tick();
            return {
              open: openOverlay() === "worktree",
              loading: worktreeLoading(),
              error: worktreeError(),
              canFallback:
                !ctrl.created &&
                !ctrl.submissions.pending &&
                !ctrl.hasPendingFirstSend &&
                !ctrl.hasPendingWorktreeCancel &&
                ctrl.phase !== "creating" &&
                ctrl.phase !== "sending" &&
                (!ctrl.tree.requestId ||
                  ["cancelled", "failed"].includes(ctrl.tree.record?.state ?? "")),
              canCancel:
                Boolean(ctrl.tree.requestId) &&
                !ctrl.created &&
                !ctrl.hasPendingWorktreeCancel &&
                !["ready", "cancelled", "failed"].includes(ctrl.tree.record?.state ?? ""),
              hasPendingCancel: ctrl.hasPendingWorktreeCancel,
              busy:
                ctrl.phase === "creating" ||
                ctrl.phase === "sending" ||
                ctrl.phase === "unknown",
            };
          }}
          actions={{
            onReload: () => void loadWorktreeOptions(),
            onChoose: (ref, envId, branch) => {
              worktreeError.set("");
              try {
                ctrl.tree.choose(ref, envId, branch);
              } catch (e) {
                worktreeError.set(e instanceof Error ? e.message : String(e));
              }
              bump();
            },
            onDisableWorktree: () => {
              worktreeError.set("");
              try {
                ctrl.tree.fallback();
              } catch (e) {
                worktreeError.set(e instanceof Error ? e.message : String(e));
              }
              bump();
            },
            onRefreshProgress: () => void handleRefreshWorktreeProgress(),
            onCancelWorktree: () => void handleCancelWorktree(),
            onCheckCancel: () => void handleCheckWorktreeCancel(),
            onFallback: handleFallback,
            onConfigureEnvironments: props.onOpenWorktreeSettings,
            onClose: () => openOverlay.set("none"),
          }}
        />

        {/* 贴合式环境条 + 圆角 20pt 草稿输入卡（1:1 对齐 Electron composer-project-bar） */}
        <View style={{ gap: 0 }}>
          {() => {
            void tick();
            const scheme = colorScheme();
            const palette = surfacePalette(scheme);
            const sel = ctrl.tree.selection;
            const rec = ctrl.tree.record;
            const envLabel = sel ? tr("Worktree · {0}", sel.ref || "HEAD") : tr("Local");
            const phase = rec ? worktreePhaseMeta(rec.state) : null;
            return (
              <View
                testID="draft.envStrip"
                style={{
                  marginLeft: 12,
                  marginRight: 12,
                  height: 34,
                  paddingLeft: 12,
                  paddingRight: 8,
                  borderTopLeftRadius: 12,
                  borderTopRightRadius: 12,
                  borderWidth: 1,
                  borderBottomWidth: 0,
                  borderColor: composerSurfaceColors(scheme).border,
                  backgroundColor: palette.surface,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
                    <Icon icon={Folder} size={13} class={iconClassFor(scheme, "muted")} />
                    <Text
                      style={{
                        fontSize: tokens.typography.meta,
                        color: palette.muted,
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {props.projectName}
                    </Text>
                  </View>
                  <Button
                    variant={openOverlay() === "worktree" || sel ? "secondary" : "ghost"}
                    size="xs"
                    testID="draft.worktreeTrigger"
                    accessibilityLabel={tr("Worktree settings · {0}", envLabel)}
                    onPress={() => {
                      openOverlay.set(openOverlay() === "worktree" ? "none" : "worktree");
                      if (openOverlay() === "worktree" && !ctrl.tree.options) void loadWorktreeOptions();
                    }}
                    labelStyle={{ fontSize: tokens.typography.meta, color: sel ? palette.text : palette.muted }}
                  >
                    <Icon icon={sel ? GitFork : Laptop} size={13} class={iconClassFor(scheme, sel ? "default" : "muted")} />
                    {envLabel}
                    {phase ? (
                      <Badge variant={phase.variant} testID="draft.worktreeTrigger.phase">
                        {phase.label}
                      </Badge>
                    ) : null}
                  </Button>
                </View>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="draft.envSettings"
                  accessibilityLabel={tr("Worktree settings")}
                  onPress={() => {
                    if (props.onOpenWorktreeSettings) props.onOpenWorktreeSettings();
                    else {
                      openOverlay.set(openOverlay() === "worktree" ? "none" : "worktree");
                      if (openOverlay() === "worktree" && !ctrl.tree.options) void loadWorktreeOptions();
                    }
                  }}
                >
                  <Icon icon={Settings} size={13} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>
            );
          }}

        {/* 圆角 20pt 草稿输入卡 */}
        <View
          testID="draft.composer.card"
          ref={bindCard}
          onLayout={e => cardWidth.set(e.bounds.size.width)}
          style={{
            borderRadius: 20,
            borderWidth: 1,
            borderColor: isComposing()
              ? surfacePalette(colorScheme()).warningText
              : composerSurfaceColors(colorScheme()).border,
            backgroundColor: composerSurfaceColors(colorScheme()).bg,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 12,
            paddingBottom: 8,
            gap: 0,
          }}
        >
          <ComposerChipStrip
            chips={chips}
            pastedBlocks={pastedBlocks}
            attachments={() => {
              void tick();
              return ctrl.draft.attachments ?? [];
            }}
            pendingUploads={() => {
              void tick();
              return ctrl.draft.files ?? [];
            }}
            actions={{
              onRemoveChip: (key) => chips.set(chips().filter((c) => c.key !== key)),
              onExpandPasted: (id) => {
                const target = pastedBlocks().find((b) => b.id === id);
                if (!target) return;
                const expanded = expand(
                  ctrl.draft.text,
                  Math.min(cursorPos(), ctrl.draft.text.length),
                  target,
                );
                const remaining = pastedBlocks().filter((b) => b.id !== id);
                pastedBlocks.set(remaining);
                ctrl.change({
                  text: expanded.text,
                  pastedBlocks: remaining,
                });
                cursorPos.set(expanded.cursor);
                bump();
              },
              onRemovePasted: (id) => {
                const remaining = pastedBlocks().filter((b) => b.id !== id);
                pastedBlocks.set(remaining);
                ctrl.change({ pastedBlocks: remaining });
                bump();
              },
              onRemoveAttachment: (index) => {
                ctrl.change({
                  attachments: (ctrl.draft.attachments ?? []).filter((_, idx) => idx !== index),
                });
                bump();
              },
              onRemoveUpload: (index) => {
                ctrl.change({
                  files: (ctrl.draft.files ?? []).filter((_, idx) => idx !== index),
                });
                bump();
              },
              onReattach: () => void handlePickFiles(),
            }}
          />

          <Input
            ref={(node) => {
              inputRef = node;
            }}
            pasteMaxSize={MAX_ATTACHMENT_BYTES}
              onPaste={event => {
                if (event.tooLarge.length) error.set(tr("Clipboard image exceeds 16 MiB limit"));
                const image = event.files.find(file => file.type.startsWith("image/"));
                if (image) void handlePasteClipboardImage(image);
              }}
              testID="draft.composer.input"
            role="textbox"
            accessibilityLabel={tr("New conversation message")}
            multiline
            submitBehavior={sendShortcut() === "enter" ? "submit" : "newline"}
            placeholder={tr("Describe the task, @ to reference files, / for commands")}
            value={(() => {
              void tick();
              return ctrl.draft.text;
            })()}
            onSelectionChange={selectionChanged}
            onChange={(event) => updateDraftText(event.value)}
            onCompositionChange={(event) => isComposing.set(event.composing)}
            onKeyDown={(event) => {
              if (isComposing()) return;
              if (suggestions.press(event.key)) return;
              if (event.key === "Escape" && openOverlay() !== "none") {
                openOverlay.set("none");
                return;
              }
              const action = enterAction(
                {
                  key: event.key,
                  isComposing: isComposing(),
                  shiftKey: event.modifiers?.shift,
                  metaKey: event.modifiers?.platform,
                  ctrlKey: event.modifiers?.control,
                },
                sendShortcut(),
              );
              if (action === "send") {
                void handleSubmit();
              }
            }}
            onFocus={() => { composerFocused.set(true); submitKeys.focus(); }}
            onBlur={() => { composerFocused.set(false); submitKeys.blur(); }}
            onSubmit={submitKeys.submit}
            style={{
              minHeight: 44,
              paddingTop: 4,
              paddingBottom: 4,
              fontSize: tokens.typography.body,
              color: surfacePalette(colorScheme()).text,
            }}
          />

          {/* 底部工具栏：左侧自适应折行控件组，右侧主发送按钮常驻右端不折行 */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 4,
              }}
            >
              <ComposerModeMenuTrigger
                open={() => openOverlay() === "mode"}
                planActive={() => {
                  void tick();
                  return Boolean(ctrl.draft.plan);
                }}
                goalActive={() => {
                  void tick();
                  return Boolean(ctrl.draft.goal);
                }}
                disabled={() => {
                  void tick();
                  return (
                    ctrl.phase === "creating" ||
                    ctrl.phase === "sending" ||
                    ctrl.phase === "unknown" ||
                    Boolean(ctrl.submissions.pending)
                  );
                }}
                onToggle={() => openOverlay.set(openOverlay() === "mode" ? "none" : "mode")}
              />

              <ComposerPermissionTrigger
                value={() => {
                  void tick();
                  return ctrl.draft.permission;
                }}
                menu={() => permissionMenu(currentCatalog()?.features)}
                open={() => openOverlay() === "permission"}
                onToggle={() =>
                  openOverlay.set(openOverlay() === "permission" ? "none" : "permission")
                }
              />

              <ComposerModeChips
                planActive={() => {
                  void tick();
                  return Boolean(ctrl.draft.plan);
                }}
                goalActive={() => {
                  void tick();
                  return Boolean(ctrl.draft.goal);
                }}
                restrictions={() => {
                  void tick();
                  return computeModeRestrictions({
                    isPlanActive: Boolean(ctrl.draft.plan),
                    hasAttachments: Boolean(
                      (ctrl.draft.files?.length ?? 0) + (ctrl.draft.attachments?.length ?? 0) > 0,
                    ),
                    goalsSupported: catalogSupportsGoals(currentCatalog()),
                    pendingLock: ctrl.phase === "unknown" || Boolean(ctrl.submissions.pending),
                  });
                }}
                onTogglePlan={(next) => {
                  ctrl.change({ plan: next, ...(next ? { goal: false } : {}) });
                  bump();
                }}
                onToggleGoal={(next) => {
                  ctrl.change({ goal: next, ...(next ? { plan: false } : {}) });
                  bump();
                }}
              />
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: 2,
              }}
            >
              <ComposerModelTrigger
                catalog={currentCatalog}
                selectedModel={() => {
                  void tick();
                  return ctrl.draft.model;
                }}
                selectedEffort={() => {
                  void tick();
                  return ctrl.draft.effort ?? "default";
                }}
                selectedTier={() => {
                  void tick();
                  return ctrl.draft.tier ?? "default";
                }}
                open={() => openOverlay() === "model"}
                anchorRef={node => { if (node) queueMicrotask(() => { if (!disposed && modelAnchor() !== node) modelAnchor.set(node); }); }}
                onToggle={() => {
                  const next = openOverlay() === "model" ? "none" : "model";
                  openOverlay.set(next);
                  if (next === "model" && catalogState().kind === "idle") void refreshCatalog();
                }}
              />

              <ComposerEffortTrigger
                catalog={currentCatalog}
                selectedModel={() => {
                  void tick();
                  return ctrl.draft.model;
                }}
                selectedEffort={() => {
                  void tick();
                  return ctrl.draft.effort ?? "default";
                }}
                open={() => openOverlay() === "effort"}
                onToggle={() => {
                  const next = openOverlay() === "effort" ? "none" : "effort";
                  openOverlay.set(next);
                  if (next === "effort" && catalogState().kind === "idle") void refreshCatalog();
                }}
              />

              <ContextMeterTrigger
                usage={() => ({ kind: "idle" })}
                open={() => false}
                disabled={() => true}
                onToggle={() => {}}
              />
            </View>

            {() => {
              void tick();
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const hasContent = Boolean(
                ctrl.draft.text.trim() ||
                  pastedBlocks().length > 0 ||
                  (ctrl.draft.files?.length ?? 0) > 0 ||
                  (ctrl.draft.attachments?.length ?? 0) > 0,
              );
              const reason = ctrl.created ? "" : sendBlock();
              const disabled =
                isComposing() ||
                picking() ||
                checking() ||
                (!ctrl.canHandoff && Boolean(ctrl.created)) ||
                ctrl.phase === "creating" ||
                ctrl.phase === "sending" ||
                ctrl.phase === "unknown" ||
                Boolean(ctrl.submissions.pending) ||
                ctrl.hasPendingFirstSend ||
                ctrl.hasPendingWorktreeCancel ||
                (ctrl.phase !== "created" && ctrl.phase !== "sent" && (!hasContent || !!reason));
              return (
                <BaseButton
                  testID="draft.composer.send"
                  accessibilityHint={reason || undefined}
                  accessibilityLabel={
                    ctrl.phase === "created" || ctrl.phase === "sent"
                      ? tr("Open created thread")
                      : tr("Send")
                  }
                  disabled={disabled}
                  onPress={() => {
                    inputRef?.blur();
                    void handleSubmit();
                  }}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: palette.accent,
                    opacity: disabled ? 0.38 : 1,
                  }}
                >
                  <Icon icon={ArrowUp} size={16} class={iconClassFor(scheme, "inverted")} />
                </BaseButton>
              );
            }}
          </View>
        </View>
        </View>
      </View>
    </View>
  );
}
