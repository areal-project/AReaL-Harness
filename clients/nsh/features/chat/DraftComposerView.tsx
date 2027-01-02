import { InlineImage, SwarmBadge, userBubbleStyle } from "./UserBubble";
import { creationNotice, type FirstMessagePreview } from "../../../client-ts/src/composer-session/index.ts";
import { ComposerQueueBar } from "./ComposerQueueBar";
import { RichComposer, type ComposerRef } from "./RichComposer";
import { composerFileDrop, prepareFiles, type ComposerFiles } from "./composer/fileInput";
import { useLayerEntry } from "../../ui-kit/layerStack";
import type { DesktopSwarm } from "../swarm/desktop";
import { composerSuggestions } from "./composer/suggestions";
import { statusText, tr } from "../../shared/i18n";
import { SessionBridge } from "../../shared/sessionStateRuntime";
import { Text, View, batch, cleanup, colorScheme, computed, effect, signal, untracked, type ViewRef } from "nsh";
import { windowState } from "nsh/desktop";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import { ArrowUp, Folder, GitFork, Laptop, Square } from "nsh-icon-lucide";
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
  SUBTLE_COLOR_TRANSITION,
  SUBTLE_OPACITY_TRANSITION,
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
  resolveDraftModel,
  modelGroups,
  permissionMenu,
  triggerAt,
  swarmBrief,
  swarmMessage,
  type Candidate,
  type Catalog,
  type Effort,
  type ModelOption,
  type Project,
} from "./composer/catalog";
import { Preferences } from "./composer/controller";
import { DraftComposer, type DraftHandoffPayload } from "./composer/draft";
import {
  MAX_ATTACHMENTS,
  catalogSupportsGoals,
  composeFinalMessageText,
  computeModeRestrictions,
  createPastedBlockId,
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
  swarm?: DesktopSwarm;
  project: Project;
  currentGeneration?: () => string | null;
  projectCatalogRevision?: () => string | undefined;
  healthyConnection?: () => string | undefined;
  projectName: string;
  sourceRoot: string;
  projectThreads?: { threadId: string; title: string }[];
  onCreated: (
    target: { projectId: string; threadId: string },
    preservedDraft: PreservedDraftHandoff | undefined,
    isCurrent: () => boolean,
    revealSwarm?: boolean,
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

export function FirstMessageBubble(props: { preview: FirstMessagePreview }) {
  const brief = swarmBrief(props.preview.text);
  return (
    <View class="w-full gap-3 pt-5">
      <View class="flex-row justify-end">
        <View
          testID="draft.preview"
          style={userBubbleStyle(colorScheme())}
        >
          {brief ? <SwarmBadge /> : null}
          {props.preview.text ? <Text style={{ color: surfacePalette(colorScheme()).text, fontSize: tokens.typography.body, lineHeight: 21, numberOfLines: 6 }}>{brief || props.preview.text}</Text> : null}
          {props.preview.images.map(image => <InlineImage image={image} />)}
          {props.preview.attachments.length ? (
            <Text style={{ color: surfacePalette(colorScheme()).muted, fontSize: tokens.typography.meta, numberOfLines: 2 }}>{props.preview.attachments.join(" · ")}</Text>
          ) : null}
        </View>
      </View>
      <View class="flex-row items-center gap-2">
        <Spinner size="xs" />
        <Text class="text-xs text-muted-foreground">{tr("Starting")}</Text>
      </View>
    </View>
  );
}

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
  const cardWidth = signal(0);
  const cardHeight = signal(0);
  const cardAnchor = signal<ViewRef | undefined>(undefined);
  const bindCard = (node: ViewRef | undefined) => {
    queueMicrotask(() => {
      if (!disposed && cardAnchor() !== node) cardAnchor.set(node);
    });
  };
  const permissionAnchor = signal<ViewRef | undefined>(undefined);
  const bindPermissionAnchor = (node: ViewRef | undefined) => {
    queueMicrotask(() => {
      if (!disposed && permissionAnchor() !== node) permissionAnchor.set(node);
    });
  };
  const sendShortcut = signal<"enter" | "modifier">("enter");
  const isComposing = signal(false);
  const picking = signal(false);
  const checking = signal(false);

  // `/` · `$` · `@` 触发与候选状态
  const cursorPos = signal(ctrl.editor.text.length);
  const dismissedTrigger = signal<string | null>(null);
  const fileDrop = composerFileDrop(event => void handlePickFiles(event));
  const chips = signal<SelectedReferenceChip[]>(initialChips);
  const pastedBlocks = signal<PastedBlock[]>(ctrl.editor.pastedBlocks ?? []);
  let inputRef: ComposerRef | undefined;
  let disposed = false;
  const layer = useLayerEntry({
    kind: "popover",
    open: () => openOverlay() !== "none",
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
    const base = ctrl.pendingHandoff();
    preserveDraft ||= Boolean(base);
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
        : textWithChips || (base ? { text: "" } : undefined)
      : undefined;
    try {
      const ok = await ctrl.handoff((isCurrent) => props.onCreated(target, preserved, isCurrent, ctrl.revealSwarm));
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
    if (ctrl.preview && ctrl.revision === ctrl.preview.draftRevision) {
      cursorPos.set(0);
      chips.set([]);
    } else if (!ctrl.preview && cursorPos() === 0 && ctrl.draft.text) cursorPos.set(ctrl.draft.text.length);
    pastedBlocks.set(ctrl.editor.pastedBlocks ?? []);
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

  const modelChoice = computed(() => {
    void tick();
    return resolveDraftModel(currentCatalog(), ctrl.draft);
  });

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
      if (cat.projectId !== ctrl.project.projectId || cat.serviceGeneration !== ctrl.project.serviceGeneration ||
          (props.currentGeneration && props.currentGeneration() !== cat.serviceGeneration)) throw Error("Catalog changed");
      catalogState.set({ kind: "ready", catalog: cat });
      const choice = resolveDraftModel(cat, ctrl.draft);
      if (!ctrl.draft.model && choice.sendable) {
        ctrl.change({ model: choice.sendable, effort: choice.effort });
        bump();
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

  const toggleWorktree = () => {
    openOverlay.set(openOverlay() === "worktree" ? "none" : "worktree");
    if (openOverlay() === "worktree" && !ctrl.tree.options) void loadWorktreeOptions();
  };

  // 冷启动可先发布服务代际，再在同代际发布可用目录。只随本项目更新，保留编辑器和未决创建的归属。
  let lastRevision = untracked(() => props.modelsCatalogRevision?.());
  let lastProjectRevision = untracked(() => props.projectCatalogRevision?.());
  effect(() => {
    const generation = props.currentGeneration?.();
    const revision = props.modelsCatalogRevision?.();
    const projectRevision = props.projectCatalogRevision?.();
    tick(); // 未决创建结算后再次检查锁定期间的换代。
    const rebound = generation && ctrl.rebindGeneration(generation);
    if (props.currentGeneration && generation !== ctrl.project.serviceGeneration) return;
    if (!rebound && revision === lastRevision && projectRevision === lastProjectRevision) return;
    lastRevision = revision;
    lastProjectRevision = projectRevision;
    untracked(() => void refreshCatalog());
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
    const trig = triggerAt(ctrl.editor.text, cursorPos());
    if (!trig) return undefined;
    const sig = `${trig.symbol}:${trig.start}:${trig.query}`;
    if (dismissedTrigger() === sig) return undefined;
    return trig;
  };

  const dismissSuggestions = () => {
    const trig = activeTrigger();
    if (trig) dismissedTrigger.set(`${trig.symbol}:${trig.start}:${trig.query}`);
  };
  const draftAgentProfile = () => {
    const cat = currentCatalog();
    if (!cat) return undefined;
    if (cat.defaultProfile?.id && cat.defaultProfile?.revision) {
      return { id: cat.defaultProfile.id, revision: cat.defaultProfile.revision };
    }
    const first = cat.profiles?.[0];
    return first?.id && first?.revision ? { id: first.id, revision: first.revision } : undefined;
  };
  const suggestions = composerSuggestions({
    swarmAvailable: () => {
      void tick();
      return !!props.swarm?.available() && !ctrl.draft.plan && !ctrl.draft.goal;
    },
    trigger: activeTrigger,
    menuOpen: () => openOverlay() === "mode",
    target: () => ({
      host: props.host,
      project: { ...props.project, serviceGeneration: props.currentGeneration?.() ?? props.project.serviceGeneration },
      agentProfile: draftAgentProfile(),
    }),
    threads: () => props.projectThreads ?? [],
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

  const updateDraftText = (text: string, cursor: number) => {
    if (text === ctrl.editor.text) return;
    ctrl.change({ text });
    cursorPos.set(cursor);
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
      if (item.id === "files" || item.id === "swarm") {
        const replaced = replaceTriggerRange(ctrl.draft.text, trig, item.id === "swarm" ? "/swarm " : "@");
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

  const handlePickFiles = async (event?: ComposerFiles) => {
    if (picking() || isComposing() || ctrl.phase === "creating" || ctrl.phase === "sending" || ctrl.phase === "unknown") return;
    picking.set(true);
    error.set("");
    try {
      const existingCount = (ctrl.draft.files?.length ?? 0) + (ctrl.draft.attachments?.length ?? 0);
      const { files, warning } = event
        ? await prepareFiles(event, existingCount)
        : { files: JSON.parse(await SessionBridge.pickUploads() ?? "[]") as Upload[], warning: "" };
      if (disposed) return;
      if (warning) error.set(warning);
      if (!files.length) return;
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

  const handleSubmit = async () => {
    if (disposed || picking() || isComposing() || checking()) return;
    if (ctrl.canQueue && (ctrl.editor.text.trim() || pastedBlocks().length)) {
      const revision = ctrl.revision;
      const text = composeFinalMessageText(ctrl.editor.text, pastedBlocks(), chips());
      batch(() => {
        if (ctrl.enqueueFollowUp(text, revision)) {
          cursorPos.set(0);
          chips.set([]);
          error.set("");
        }
      });
      return;
    }
    if (ctrl.phase === "creating" || ctrl.phase === "sending") return;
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
      // 重新选择提示随目录和草稿更新，不能让回车将它固化为创建错误。
      if (!modelChoice().reselect) error.set(blocked);
      return;
    }
    // 绝不把 pastedBlocks 写回 ctrl.draft.text，保持块与正文独立，失败重试不二次拼入。
    if (chips().length > 0) {
      const brief = swarmBrief(ctrl.draft.text);
      const body = composeFinalMessageText(brief ?? ctrl.draft.text, [], chips());
      const textWithRefs = brief === undefined ? body : swarmMessage(body);
      if (textWithRefs !== ctrl.draft.text) {
        ctrl.change({ text: textWithRefs });
      }
    }
    restored.set(false);
    error.set("");
    bump();
    try {
      const res = await ctrl.submit(cat, { swarm: props.swarm });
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

  const restored = signal(false);
  const handleCheck = async () => {
    if (disposed || checking()) return;
    checking.set(true);
    error.set("");
    try {
      const created = await ctrl.check();
      if (disposed) return;
      if (ctrl.phase === "editing") restored.set(true);
      if (created && ctrl.phase === "created" && ctrl.canHandoff) void handoffCreatedThread(created, true);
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

  let lastLookup: string | undefined;
  effect(() => {
    tick();
    const connection = props.healthyConnection ? props.healthyConnection() : props.host.connectionIdentity?.()?.connectionId;
    const pending = ctrl.submissions.pending;
    if (!connection || checking() || ctrl.phase !== "unknown" || pending?.method !== "session.create" || pending.sending) return;
    const key = JSON.stringify([pending.commandId, connection]);
    if (lastLookup === key) return;
    lastLookup = key;
    queueMicrotask(() => {
      if (!disposed && ctrl.submissions.pending?.commandId === pending.commandId) void handleCheck();
    });
  });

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

  const preview = () => { tick(); return ctrl.preview; };
  const horizontalPadding = () =>
    transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120);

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
          justifyContent: preview() ? "flex-start" : "center",
          alignItems: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          gap: tokens.spacing.sm,
        }}
      >
        {() => {
          void tick();
          if (ctrl.preview) return (
            <View style={{ width: "100%", maxWidth: BREAKPOINTS.chatTrackWidth }}>
              <FirstMessageBubble preview={ctrl.preview} />
            </View>
          );
          return (
            <View class="w-full items-center pb-28">
              <Text testID="draft.heroHeading" class="text-[26px] font-medium text-foreground">
                {tr("What should we build in {0}?", props.projectName)}
              </Text>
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
          const notice = creationNotice({
            phase, pending, hasPendingFirstSend: ctrl.hasPendingFirstSend,
            hasPendingWorktreeCancel: ctrl.hasPendingWorktreeCancel,
          }, err);
          const dismissible = phase === "unknown" && pending?.method === "session.create" &&
            !ctrl.followUps.length && !ctrl.stopOnAcceptance && !pending.worktree && !pending.sending && !ctrl.created && !ctrl.hasPendingWorktreeCancel;
          const blocked = phase === "editing" || phase === "failed" ? sendBlock() : "";
          const scheme = colorScheme();
          return (
            <View class="gap-1">
              {blocked && (modelChoice().reselect || (!err && catalogState().kind === "error")) ? (
                <Text testID="draft.sendBlock" style={{ color: surfacePalette(scheme).muted, fontSize: tokens.typography.meta }}>
                  {blocked}
                </Text>
              ) : null}
              {notice === "error" ? (
                <Alert variant="destructive" testID="draft.error">
                  <AlertDescription>{statusText(err)}</AlertDescription>
                  <AlertAction>
                    <Button variant="ghost" size="xs" onPress={() => error.set("")}>
                      {tr("Dismiss")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {restored() && phase === "editing" ? (
                <Alert variant="info" testID="draft.restored">
                  <AlertTitle>{tr("Draft restored. Review it before sending.")}</AlertTitle>
                  <AlertAction>
                    <Button variant="ghost" size="xs" testID="draft.dismissRestored" onPress={() => restored.set(false)}>
                      {tr("Dismiss")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}
              {notice === "unknown" ? (
                <Alert variant="warning" testID="draft.phase.unknown">
                  <AlertTitle>{tr("Creation status unconfirmed")}</AlertTitle>
                  <AlertDescription>
                    {err ? statusText(err) + " " : ""}
                    {dismissible ? tr("The original request may still succeed. Dismissing keeps your draft and does not resend it.") : tr("Your draft is preserved and will not be re-submitted automatically. Check the original request status first.")}
                  </AlertDescription>
                  <AlertAction>
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      {dismissible ? (
                        <Button testID="draft.dismissCreate" variant="ghost" size="xs" disabled={checking()}
                          onPress={() => { ctrl.dismissCreation(pending.commandId); error.set(""); bump(); }}>
                          {tr("Keep draft")}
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

              {phase === "creating" && ctrl.tree.requestId && !ctrl.created ? (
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
                      {tr("Preparing worktree and creating conversation…")}
                    </Text>
                  </View>
                  <Button variant="outline" size="xs" testID="draft.busy.cancelWorktree"
                    onPress={() => void handleCancelWorktree()}>
                    {tr("Cancel")}
                  </Button>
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
          onHighlight={index => suggestions.index.set(index)}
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
          anchor={() => permissionAnchor() ?? cardAnchor()}
          offset={Math.max(6, cardHeight() - 28)}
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
          anchor={cardAnchor}
          onDismiss={reason => layer.dismiss(reason)}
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
            onConfigureEnvironments: props.onOpenWorktreeSettings ? () => {
              openOverlay.set("none");
              props.onOpenWorktreeSettings?.();
            } : undefined,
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
                    onPress={toggleWorktree}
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
                  accessibilityLabel={tr("Local Worktree")}
                  onPress={toggleWorktree}
                >
                  <Icon icon={GitFork} size={13} class={iconClassFor(scheme, sel ? "default" : "muted")} />
                </Button>
              </View>
            );
          }}

        {/* 圆角 20pt 草稿输入卡 */}
        <View
          testID="draft.composer.card"
          onFileDragEnter={fileDrop.enter}
          onFileDragLeave={fileDrop.leave}
          onFileDrop={fileDrop.drop}
          ref={bindCard}
          onLayout={(e) => {
            cardWidth.set(e.bounds.size.width);
            cardHeight.set(e.bounds.size.height);
          }}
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
          {() => fileDrop.highlighted() ? (
            <View testID="composer.dropHighlight" class="pointer-events-none absolute inset-0 rounded-[20px] border-2 border-primary" />
          ) : null}
          <ComposerQueueBar
            fused queue={() => undefined} runningTurnId={() => undefined} onEdit={() => {}}
            localRows={() => { tick(); return ctrl.followUps.filter(row => row.status !== "failed"); }}
            onRemove={id => ctrl.discardFollowUp(id)}
          />
          {() => {
            tick();
            const locked = Boolean(ctrl.submissions.pending || ctrl.created);
            return [...ctrl.rejected, ...ctrl.followUps.filter(row => row.status === "failed")].map(row => (
              <View testID="composer.local.failed" class="flex-row items-center gap-2 px-2 py-1 rounded-sm bg-muted">
                <Badge variant="warning">{row.reason}</Badge>
                <Text class="flex-1 truncate text-xs text-foreground">{row.text}</Text>
                <Button variant="ghost" size="xs" testID="draft.restoreFollowUp" disabled={locked}
                  onPress={() => ctrl.review(row.id, true)}>{tr("Edit")}</Button>
                <Button variant="ghost" size="xs" disabled={locked}
                  onPress={() => ctrl.review(row.id, false)}>{tr("Remove")}</Button>
              </View>
            ));
          }}
          <ComposerChipStrip
            chips={() => { tick(); return ctrl.preview ? [] : chips(); }}
            pastedBlocks={pastedBlocks}
            attachments={() => {
              void tick();
              return ctrl.editor.attachments ?? [];
            }}
            pendingUploads={() => {
              void tick();
              return ctrl.editor.files ?? [];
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

          <RichComposer
            ref={node => { inputRef = node; }}
            testID="draft.composer.input"
            accessibilityLabel={tr("New conversation message")}
            value={() => { tick(); return ctrl.editor.text; }}
            change={updateDraftText}
            composing={active => isComposing.set(active)}
            onSelection={selectionChanged}
            suggestions={{ open: () => Boolean(activeTrigger()), press: suggestions.press, cursor: cursorPos,
              submitOnEnter: () => ctrl.editor.text.trim() === "/swarm" }}
            onEscape={() => {
              if (openOverlay() !== "none") openOverlay.set("none");
              else if (props.host.authority?.()?.capabilities.canInterrupt) ctrl.requestStop();
            }}
            onFoldPaste={text => {
              const next: PastedBlock[] = [...pastedBlocks(), { kind: "pasted-text", text, id: createPastedBlockId() }];
              pastedBlocks.set(next);
              ctrl.change({ pastedBlocks: next });
              bump();
              return true;
            }}
            onFiles={event => void handlePickFiles(event)}
            sendShortcut={sendShortcut()}
            submit={() => void handleSubmit()}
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
                anchorRef={bindPermissionAnchor}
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
                selectedModel={() => modelChoice().model}
                open={() => openOverlay() === "model"}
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
                selectedTier={() => {
                  void tick();
                  return ctrl.draft.tier ?? "default";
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
              const editor = ctrl.editor;
              const hasText = Boolean(editor.text.trim() || pastedBlocks().length);
              const hasFiles = Boolean(editor.files?.length || editor.attachments?.length);
              const stop = ctrl.stoppableRequest && props.host.authority?.()?.capabilities.canInterrupt;
              const queue = ctrl.canQueue && (ctrl.phase === "creating" || hasText);
              const reason = ctrl.created || stop || queue ? "" : sendBlock();
              const disabled = isComposing() || picking() || checking() || (queue
                ? !hasText || hasFiles || editor.goal === true
                : (!ctrl.canHandoff && Boolean(ctrl.created)) || ctrl.phase === "creating" ||
                  ctrl.phase === "sending" || ctrl.phase === "unknown" || Boolean(ctrl.submissions.pending) ||
                  ctrl.hasPendingFirstSend || ctrl.hasPendingWorktreeCancel ||
                  (!ctrl.created && ((!hasText && !hasFiles) || !!reason)));
              return (
                <View class="flex-row items-center gap-1.5">
                  {stop ? (
                    <Button variant="outline" size="sm" iconOnly
                      class={`w-7 h-7 rounded-full hover:bg-nav-hover active:bg-nav-selected-hover ${SUBTLE_COLOR_TRANSITION}`}
                      testID="draft.composer.stop" accessibilityLabel={tr("Stop response")}
                      disabled={Boolean(ctrl.stopOnAcceptance)} onPress={() => ctrl.requestStop()}>
                      <Icon icon={Square} size={12} class={iconClassFor(scheme, "default")} />
                    </Button>
                  ) : null}
                  {!stop || (queue && hasText) ? <BaseButton
                    testID="draft.composer.send"
                    accessibilityHint={reason || undefined}
                    accessibilityLabel={queue ? tr("Queue message") : ctrl.created ? tr("Open created thread") : tr("Send")}
                    disabled={disabled}
                    onPress={() => {
                      if (!queue) inputRef?.blur();
                      void handleSubmit();
                    }}
                    class={`w-7 h-7 rounded-full items-center justify-center bg-primary hover:opacity-90 active:opacity-80 disabled:opacity-40 disabled:hover:opacity-40 ${SUBTLE_OPACITY_TRANSITION}`}
                  >
                    <Icon icon={ArrowUp} size={16} class={iconClassFor(scheme, "inverted")} />
                  </BaseButton> : null}
                </View>
              );
            }}
          </View>
        </View>
        </View>
      </View>
    </View>
  );
}
