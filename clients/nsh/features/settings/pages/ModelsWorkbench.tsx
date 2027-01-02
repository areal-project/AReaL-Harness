import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { KeyRound, Plus, RefreshCw } from "nsh-icon-lucide";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Input,
  Separator,
  Spinner,
} from "nsh-longbridge";
import type {
  SubscriptionSnapshot,
  WorkbenchProviderCommandParams,
  WorkbenchProviderConfig,
  WorkbenchProviderDefinition,
  WorkbenchProviderDraft,
  WorkbenchProviderStatus,
} from "../../../../client-ts/generated/host-protocol";
import {
  applyScopedBulkToggle,
  computeFrozenModelOrder,
  guessProviderFromApiKeyPrefix,
  pickSmartDefaultModels,
} from "../../../../client-ts/src/provider-helpers/index.ts";
import {
  SettingsGroup,
  SettingsNotice,
  SettingsSearchInput,
  SettingsSwitch,
} from "../../../components/settings-kit";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import {
  ModelsController,
  ProviderEditor,
  SettingsReader,
  SubscriptionController,
  duplicateProviderDraft,
  isKeylessDefinition,
  providerApplyNotice,
  providerDraft,
  providerGroups,
  type EditableModel,
  type NativeSettingsProjectItem,
  type SettingsTarget,
} from "../settingsController";
import {
  ChatGPTSubscriptionSection,
  resolveSubscriptionStatus,
} from "./ChatGPTSubscriptionSection";
import {
  PendingUnknownBannerList,
  type SharedSettingsPageContext,
} from "./GeneralAndAppearancePages";
import { ModelEditorDialog, ModelRow } from "./ModelRow";
import {
  LocalSourceRow,
  ProviderGroupHeader,
  ProviderListItem,
  StatusIndicator,
  resolveProviderStatus,
} from "./ProviderCard";
import {
  AddCustomProviderDialog,
  ProviderConnectionEditor,
  TestConnectionControl,
  extractHost,
  providerCopy,
} from "./ProviderConnectionEditor";
import {
  canonicalPresetId,
  isCustomOrClonedProvider,
  providerBrandIcon,
} from "./providerIcons";

type LocalSourceEntry = NonNullable<WorkbenchProviderStatus["localSources"]>[number];
type ActiveSelection =
  | { kind: "provider"; id: string }
  | { kind: "preset"; defId: string; isClone?: boolean }
  | { kind: "chatgpt" }
  | null;

type SwitchTarget =
  | { kind: "provider"; id: string }
  | { kind: "preset"; def: WorkbenchProviderDefinition; prefillKey?: string }
  | { kind: "clone"; draft: WorkbenchProviderDraft; auth: "apiKey" | "none"; defId: string }
  | { kind: "chatgpt"; codexHint?: boolean }
  | { kind: "empty" };

const MAX_ENABLED_MODELS = 64;
const MAX_DISCOVERED_MODELS = 512;

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

function localSourceKey(entry: LocalSourceEntry): string {
  return "envVar" in entry ? `env:${entry.envVar}` : `${entry.source}:${entry.providerId}`;
}

function hasUnsavedConnectionEdits(
  ed: ProviderEditor,
  saved: WorkbenchProviderConfig | undefined,
  secretValue: string,
): boolean {
  if (!saved) return true;
  if (secretValue.length > 0 || ed.credentialsChanged) return true;
  const savedAuth = saved.connection?.authentication === "none" ? "none" : "apiKey";
  if (ed.authentication !== savedAuth) return true;
  if (ed.draft.name !== saved.name) return true;
  if (ed.draft.baseUrl !== saved.baseUrl) return true;
  if (ed.draft.protocol !== saved.protocol) return true;
  if ((ed.draft.apiKeyHeader ?? "") !== (saved.apiKeyHeader ?? "")) return true;
  if ((ed.draft.apiVersion ?? "") !== (saved.apiVersion ?? "")) return true;
  if ((ed.draft.parameters?.maxOutputTokens ?? null) !== (saved.parameters?.maxOutputTokens ?? null)) {
    return true;
  }
  if ((ed.draft.enabled !== false) !== (saved.enabled !== false)) return true;
  return false;
}

function findDefinitionFor(
  definitions: readonly WorkbenchProviderDefinition[],
  providerOrDefId: string | WorkbenchProviderConfig | undefined,
): WorkbenchProviderDefinition | undefined {
  if (!providerOrDefId) return undefined;
  const target =
    typeof providerOrDefId === "string"
      ? canonicalPresetId(providerOrDefId)
      : canonicalPresetId(providerOrDefId.connection?.definitionId ?? providerOrDefId.id);
  return definitions.find((d) => canonicalPresetId(d.id) === target);
}

export function ModelsPage(props: {
  ctx: SharedSettingsPageContext;
  projects: () => readonly NativeSettingsProjectItem[];
  activeProjectId?: () => string | undefined;
  initialView?: "provider" | "modelEditor" | "chatgpt";
}) {
  const scopeProject = () =>
    props.projects().find((p) => p.projectId === props.activeProjectId?.()) ?? props.projects()[0];
  const resolveTarget = (): SettingsTarget => {
    const project = scopeProject();
    const sourceId = props.ctx.sourceId?.() ?? project?.alias?.sourceId ?? "local";
    return {
      sourceId,
      projectId: project?.alias?.projectId ?? project?.projectId,
    };
  };

  let controller = new ModelsController(props.ctx.host, resolveTarget());
  let subController = new SubscriptionController(props.ctx.host, resolveTarget());
  const listReader = new SettingsReader<WorkbenchProviderStatus>();
  const subReader = new SettingsReader<SubscriptionSnapshot>();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);

  const searchQuery = signal("");
  const modelSearch = signal("");
  const activeSelection = signal<ActiveSelection>(
    props.initialView === "chatgpt" ? { kind: "chatgpt" } : null,
  );
  const advancedExpanded = signal(false);
  const codexOauthHint = signal(false);

  // Detected local sources from `providers.read` `detectLocal`
  const localSources = signal<LocalSourceEntry[]>([]);
  const settingUpLocalKey = signal<string | null>(null);

  // Zero-enabled Quick Paste key state (transient; cleared on blur/unmount)
  const quickPasteKey = signal("");

  let editor: ProviderEditor | null = null;
  let frozenOrderSnapshot: string[] = [];
  const manualModelIdsByProvider = new Map<string, Set<string>>();
  const discoveredIdsByProvider = new Map<string, Set<string>>();
  const editorVersion = signal(0);
  const fieldVersion = signal(0);
  const bumpEditor = () => editorVersion.set(editorVersion() + 1);

  // Transient credential preview & input (cleared on blur/unmount/switch)
  const secretInput = signal("");
  const revealedKey = signal("");
  const revealingKey = signal(false);
  const draftKeyVisible = signal(false);

  // Modals & confirmations
  const addCustomOpen = signal(false);
  const modelEditorTarget = signal<{ model: EditableModel; previousId?: string } | null>(null);
  const pendingSwitchTarget = signal<SwitchTarget | null>(null);
  let stagedSwitchTarget: SwitchTarget | null = null;
  const confirmResetStorageOpen = signal(false);
  const confirmDeleteMode = signal<"remove" | "removeAndApply" | null>(null);
  let stagedDeleteMode: "remove" | "removeAndApply" | null = null;

  // Probe & discovery state
  const probeStatus = signal("");
  const probeError = signal("");
  const probing = signal(false);
  const probingModelId = signal<string | null>(null);
  const modelProbeResults = signal<Record<string, { ok: boolean; text: string }>>({});
  const discovering = signal(false);
  let selectionEpoch = 0;
  let probeEpoch = 0;
  let discoveryEpoch = 0;

  const saving = signal(false);
  const errorText = signal("");
  const editorError = signal("");
  const savedNotice = signal<string | ReturnType<typeof providerApplyNotice>>("");
  const projectModelsWarning = signal("");

  let disposed = false;
  let uiRevealEpoch = 0;
  let unsubscribeCtrl = controller.subscribe(() => {
    if (!disposed) bump();
  });
  let unsubscribeSubMain = subController.subscribe(() => {
    if (!disposed) bump();
  });
  let unsubscribeSubCancel = subController.cancellation.subscribe(() => {
    if (!disposed) bump();
  });

  const hidePreview = () => {
    uiRevealEpoch += 1;
    controller.hide();
    revealedKey.set("");
    revealingKey.set(false);
    draftKeyVisible.set(false);
  };
  const clearTransientSecret = () => {
    hidePreview();
    if (editor) editor.credentialsChanged = false;
    secretInput.set("");
    quickPasteKey.set("");
  };

  const unsubWindowBlur = props.ctx.onWindowBlur?.(() => {
    if (!disposed) clearTransientSecret();
  });

  cleanup(() => {
    disposed = true;
    clearTransientSecret();
    listReader.invalidate();
    subReader.invalidate();
    unsubscribeCtrl();
    unsubscribeSubMain();
    unsubscribeSubCancel();
    unsubWindowBlur?.();
  });

  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);
  const canFullCrud = () =>
    !props.ctx.caps().readOnly &&
    !props.ctx.caps().olderHost &&
    props.ctx.caps().canWriteProvidersDefault &&
    props.ctx.caps().canWriteProvidersApply;

  const currentStatus = (): WorkbenchProviderStatus | null => {
    void tick();
    return listReader.state.kind === "ready" ? listReader.state.value : null;
  };

  const currentSubSnapshot = (): SubscriptionSnapshot | null => {
    void tick();
    return subReader.state.kind === "ready" ? subReader.state.value : null;
  };

  const captureFrozenOrder = (models: readonly EditableModel[]) => {
    const enabledIds = models.filter((m) => m.enabled !== false).map((m) => m.id);
    const disabledIds = models.filter((m) => m.enabled === false).map((m) => m.id);
    frozenOrderSnapshot = [...enabledIds, ...disabledIds];
  };

  const openProviderEditor = (
    item: WorkbenchProviderConfig | WorkbenchProviderDefinition,
    rev: string,
    opts: {
      isNew: boolean;
      isClone?: boolean;
      prefillKey?: string;
      keepAdvanced?: boolean;
      keepModelSearch?: boolean;
    },
  ) => {
    clearTransientSecret();
    probeStatus.set("");
    probeError.set("");
    editorError.set("");
    modelProbeResults.set({});
    probingModelId.set(null);
    discoveryEpoch += 1;
    discovering.set(false);
    if (!opts.keepModelSearch) {
      modelSearch.set("");
    }
    codexOauthHint.set(false);
    if (!opts.keepAdvanced) {
      advancedExpanded.set(false);
    }
    try {
      const draft = providerDraft(item);
      const auth: "apiKey" | "none" =
        "connection" in item
          ? item.connection?.authentication === "none"
            ? "none"
            : "apiKey"
          : isKeylessDefinition(item)
            ? "none"
            : "apiKey";
      editor = new ProviderEditor(draft, rev, auth);
      if (opts.prefillKey) {
        secretInput.set(opts.prefillKey);
        editor.credentialsChanged = true;
      }
      captureFrozenOrder(editor.draft.models);
      activeSelection.set(
        opts.isNew
          ? { kind: "preset", defId: item.id, isClone: opts.isClone }
          : { kind: "provider", id: item.id },
      );
      bumpEditor();
    } catch (error) {
      errorText.set(errMsg(error));
    }
  };

  const openDraftEditor = (
    draft: WorkbenchProviderDraft,
    rev: string,
    auth: "apiKey" | "none",
    defId: string,
    isClone: boolean,
  ) => {
    clearTransientSecret();
    probeStatus.set("");
    probeError.set("");
    editorError.set("");
    modelProbeResults.set({});
    probingModelId.set(null);
    discoveryEpoch += 1;
    discovering.set(false);
    modelSearch.set("");
    codexOauthHint.set(false);
    advancedExpanded.set(false);
    editor = new ProviderEditor(draft, rev, auth);
    captureFrozenOrder(editor.draft.models);
    activeSelection.set({ kind: "preset", defId, isClone });
    bumpEditor();
  };

  const refreshSubscription = async (preserveFeedback = false) => {
    if (disposed || !props.ctx.host.localSettings) return;
    if (!preserveFeedback) errorText.set("");
    await subReader.load(() => subController.readAccount());
    if (!disposed) bump();
  };

  const loadLocalSources = async () => {
    if (disposed || !props.ctx.host.workbenchRead) return;
    try {
      const detected = await controller.detectLocal();
      if (!disposed && Array.isArray(detected.localSources)) {
        localSources.set(detected.localSources);
      }
    } catch {
      // Best-effort local detection; older hosts or non-local sessions simply return empty.
    }
  };

  const load = async (recheck = false) => {
    hidePreview();
    if (disposed || !props.ctx.host.workbenchRead) return;
    errorText.set("");
    editorError.set("");
    projectModelsWarning.set("");
    const nextTarget = resolveTarget();
    if (
      nextTarget.sourceId !== controller.target.sourceId ||
      nextTarget.projectId !== controller.target.projectId
    ) {
      selectionEpoch += 1;
      probeEpoch += 1;
      probing.set(false);
      probingModelId.set(null);
      clearTransientSecret();
      discoveryEpoch += 1;
      discovering.set(false);
      unsubscribeCtrl();
      unsubscribeSubMain();
      unsubscribeSubCancel();
      savedNotice.set("");
      controller = new ModelsController(props.ctx.host, nextTarget);
      subController = new SubscriptionController(props.ctx.host, nextTarget);
      unsubscribeCtrl = controller.subscribe(() => {
        if (!disposed) bump();
      });
      unsubscribeSubMain = subController.subscribe(() => {
        if (!disposed) bump();
      });
      unsubscribeSubCancel = subController.cancellation.subscribe(() => {
        if (!disposed) bump();
      });
    }

    const res = await listReader.load(() => controller.list(recheck));
    if (disposed) return;
    if (res.kind === "ready") {
      const st = res.value;
      if (Array.isArray(st.localSources)) {
        localSources.set(st.localSources);
      }
      const curSel = activeSelection();
      if (!curSel) {
        if (props.initialView === "chatgpt") {
          activeSelection.set({ kind: "chatgpt" });
        } else {
          const preferred =
            st.data.find((p) => p.enabled !== false && p.id !== "chatgpt-siwc") ??
            st.data.find((p) => p.id !== "chatgpt-siwc");
          if (preferred) {
            openProviderEditor(preferred, st.revision, { isNew: false });
            if (props.initialView === "modelEditor" && preferred.models[0]) {
              modelEditorTarget.set({
                model: { ...preferred.models[0] },
                previousId: preferred.models[0].id,
              });
            }
          } else {
            const firstPreset = st.definitions.find(
              (d) => d.kind === "api" && d.id !== "custom-compatible",
            );
            if (firstPreset) {
              openProviderEditor(firstPreset, st.revision, { isNew: true });
            }
          }
        }
      } else if (curSel.kind === "provider") {
        const refreshed = st.data.find((p) => p.id === curSel.id);
        if (refreshed && (!editor || (!editor.dirty && secretInput().length === 0))) {
          const prevFrozen = [...frozenOrderSnapshot];
          openProviderEditor(refreshed, st.revision, {
            isNew: false,
            keepAdvanced: advancedExpanded(),
            keepModelSearch: true,
          });
          // Preserve frozen sort order on in-place refresh of the same provider!
          if (prevFrozen.length > 0) {
            frozenOrderSnapshot = prevFrozen;
            bumpEditor();
          }
        }
      }
    } else if (res.kind === "error") {
      errorText.set(errMsg(res.error));
    }
    bump();

    const activeId = props.activeProjectId?.();
    const project =
      (activeId ? props.projects().find((p) => p.projectId === activeId) : undefined) ??
      props.projects()[0];
    if (project) {
      try {
        if (props.ctx.host.composerModels && project.serviceGeneration) {
          await props.ctx.host.composerModels(project.projectId, project.serviceGeneration);
        } else if (props.ctx.host.workbenchRead) {
          await props.ctx.host.workbenchRead("project.models", {}, { projectId: project.projectId });
        }
      } catch (error) {
        if (!disposed) {
          projectModelsWarning.set(`${props.ctx.copy().models.projectCheckFailed} (${errMsg(error)})`);
        }
      }
    }
  };

  queueMicrotask(() => {
    if (!disposed) {
      void load(false);
      void refreshSubscription(true);
      void loadLocalSources();
    }
  });

  const isControllerLocked = () => {
    void tick();
    return Boolean(controller.pending);
  };

  const providerFieldsDisabled = (ed: ProviderEditor) =>
    ed !== editor || !canFullCrud() || isControllerLocked() || ed.draft.enabled === false;

  const runProviderCommand = async <C extends WorkbenchProviderCommandParams>(
    input: C,
    successMessage: string,
    afterSuccess?: (res: unknown) => void | Promise<void>,
  ): Promise<boolean> => {
    if (saving() || isControllerLocked()) return false;
    const owner = editor;
    saving.set(true);
    editorError.set("");
    errorText.set("");
    savedNotice.set("");
    try {
      const result = await controller.command(input);
      if (disposed) return false;
      if (afterSuccess) {
        await afterSuccess(result);
      } else {
        savedNotice.set(successMessage);
        await load(false);
        props.ctx.onModelsChanged?.();
        if (props.ctx.onRefreshShell) {
          try {
            await props.ctx.onRefreshShell();
          } catch (refreshError) {
            errorText.set(errMsg(refreshError));
          }
        }
      }
      return true;
    } catch (error) {
      if (disposed) return false;
      if (owner === editor && (input.operation === "save" || input.operation === "saveAndApply")) {
        editorError.set(errMsg(error));
      } else {
        errorText.set(errMsg(error));
      }
      return false;
    } finally {
      if (!disposed) {
        saving.set(false);
        bump();
      }
    }
  };

  const conflictsWithDefault = (ed: ProviderEditor, st: WorkbenchProviderStatus | null) => {
    const ref = st?.defaultModel;
    return ref &&
      ref.providerId === ed.draft.id &&
      (ed.draft.enabled === false ||
        !ed.draft.models.some((m) => m.id === ref.modelId && m.enabled !== false))
      ? ref
      : null;
  };

  const clearConflictingDefault = async (ed: ProviderEditor) => {
    const st = currentStatus();
    if (
      ed !== editor ||
      !canFullCrud() ||
      !conflictsWithDefault(ed, st) ||
      st?.revision !== ed.expectedRevision
    ) {
      return;
    }
    const owner = controller;
    hidePreview();
    await runProviderCommand(
      { operation: "default", model: null, expectedRevision: ed.expectedRevision },
      "",
      async (result) => {
        const receipt = result as WorkbenchProviderStatus;
        if (owner !== controller || editor !== ed) return;
        await load();
        if (disposed || owner !== controller || editor !== ed) return;
        const fresh = currentStatus();
        const baseline = fresh?.data.find((p) => p.id === ed.draft.id);
        if (
          !baseline ||
          !fresh ||
          fresh.revision !== receipt.revision ||
          fresh.defaultModel ||
          receipt.defaultModel
        ) {
          editorError.set(
            l(
              "Settings changed. Review the saved configuration before editing again.",
              "配置已变化，请重新核对已保存的设置。",
            ),
          );
          return;
        }
        editor = new ProviderEditor(
          providerDraft(baseline),
          fresh.revision,
          baseline.connection?.authentication === "none" ? "none" : "apiKey",
        );
        editor.draft = ed.draft;
        editor.authentication = ed.authentication;
        editor.credentialsChanged = ed.credentialsChanged;
        bumpEditor();
        savedNotice.set(
          l("Default cleared. Save to apply your provider edits.", "已清除默认模型。请保存供应商更改。"),
        );
        props.ctx.onModelsChanged?.();
      },
    );
  };

  type SaveProviderResult =
    | { ok: false }
    | { ok: true; providerId: string; controller: ModelsController; selectionEpoch: number };

  const saveCurrentProvider = async (): Promise<SaveProviderResult> => {
    hidePreview();
    const st = currentStatus();
    if (!editor || !st?.revision || !canFullCrud() || conflictsWithDefault(editor, st)) {
      return { ok: false };
    }
    const startController = controller;
    const startSelectionEpoch = selectionEpoch;
    const savedEditor = editor;
    const auth = editor.authentication;
    const rawKey = secretInput().trim();
    const draftId = editor.draft.id;
    const draftName = editor.draft.name;
    // Saving a new key automatically enables the provider.
    const nextDraft: WorkbenchProviderDraft =
      rawKey.length > 0 ? { ...editor.draft, enabled: true } : editor.draft;
    let savedProviderId = draftId;
    const payload: Extract<WorkbenchProviderCommandParams, { operation: "save" | "saveAndApply" }> = {
      operation: "save",
      expectedRevision: editor.expectedRevision,
      provider: nextDraft,
      authentication: auth,
      ...(auth === "apiKey" && rawKey ? { apiKey: rawKey } : {}),
    };
    const target = controller.target;
    const ok = await runProviderCommand(payload, tr("Provider saved."), async (res) => {
      const updated = res as WorkbenchProviderStatus;
      if (target !== controller.target || startController !== controller) return;
      savedProviderId =
        draftId ??
        updated.data.find((p) => !st.data.some((old) => old.id === p.id))?.id ??
        updated.data.find((p) => p.name === draftName)?.id;
      savedNotice.set(providerApplyNotice(updated, target.projectId));
      const sameDraft =
        editor === savedEditor &&
        startSelectionEpoch === selectionEpoch &&
        secretInput().trim() === rawKey;
      if (sameDraft) {
        clearTransientSecret();
        editor = null;
        if (!draftId && savedProviderId && activeSelection()?.kind === "preset") {
          activeSelection.set({ kind: "provider", id: savedProviderId });
        }
      }
      await load(false);
      props.ctx.onModelsChanged?.();
      if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
    });
    if (!ok || !savedProviderId) return { ok: false };
    return {
      ok: true,
      providerId: savedProviderId,
      controller: startController,
      selectionEpoch: startSelectionEpoch,
    };
  };

  const handleProbe = async (
    targetModelId?: string,
    bound?: {
      providerId: string;
      ownerController: ModelsController;
      expectedSelectionEpoch: number;
    },
  ) => {
    if (!editor || editor.dirty || secretInput().length > 0 || probing() || isControllerLocked()) {
      return;
    }
    const owner = editor;
    const ownerController = bound?.ownerController ?? controller;
    const ownerSelectionEpoch = bound?.expectedSelectionEpoch ?? selectionEpoch;
    const sel = activeSelection();
    if (!sel || sel.kind !== "provider") {
      if (!bound) probeError.set(tr("Save the provider first before running a connection probe."));
      return;
    }
    const targetProviderId = bound?.providerId ?? sel.id;
    if (
      ownerController !== controller ||
      ownerSelectionEpoch !== selectionEpoch ||
      sel.id !== targetProviderId ||
      owner.draft.id !== targetProviderId
    ) {
      return;
    }
    const probeModel =
      targetModelId ??
      owner.draft.models.find((m) => m.enabled !== false)?.id ??
      owner.draft.models[0]?.id;
    if (!probeModel) {
      probeError.set(tr("Add at least one model to test connection."));
      return;
    }
    const myProbeEpoch = ++probeEpoch;
    const isStillCurrent = () => {
      const currentSel = activeSelection();
      return (
        !disposed &&
        myProbeEpoch === probeEpoch &&
        ownerController === controller &&
        ownerSelectionEpoch === selectionEpoch &&
        owner === editor &&
        !owner.dirty &&
        secretInput().length === 0 &&
        currentSel?.kind === "provider" &&
        currentSel.id === targetProviderId
      );
    };
    probing.set(true);
    probingModelId.set(probeModel);
    probeError.set("");
    probeStatus.set("");
    errorText.set("");
    try {
      const res = await ownerController.command({
        operation: "probe",
        id: targetProviderId,
        modelId: probeModel,
      });
      if (isStillCurrent()) {
        const latencyText =
          typeof res.latencyMs === "number"
            ? l(`Connected · ${res.latencyMs}ms`, `已连接 · ${res.latencyMs}ms`)
            : tr("Connected ({0})", res.networkRoute === "proxy" ? tr("via proxy") : tr("direct"));
        probeStatus.set(`${latencyText} · ${probeModel}`);
        modelProbeResults.set({
          ...modelProbeResults(),
          [probeModel]: { ok: true, text: latencyText },
        });
      }
    } catch (error) {
      if (isStillCurrent()) {
        const msg = errMsg(error);
        probeError.set(msg);
        modelProbeResults.set({
          ...modelProbeResults(),
          [probeModel]: { ok: false, text: msg },
        });
      }
    } finally {
      if (!disposed && myProbeEpoch === probeEpoch) {
        probing.set(false);
        probingModelId.set(null);
      }
    }
  };

  const handleSaveAndTest = async () => {
    const saved = await saveCurrentProvider();
    if (
      !saved.ok ||
      disposed ||
      saved.controller !== controller ||
      saved.selectionEpoch !== selectionEpoch
    ) {
      return;
    }
    const sel = activeSelection();
    if (!sel || sel.kind !== "provider" || sel.id !== saved.providerId) {
      return;
    }
    await handleProbe(undefined, {
      providerId: saved.providerId,
      ownerController: saved.controller,
      expectedSelectionEpoch: saved.selectionEpoch,
    });
  };

  // Auto-save model changes when there are no unsaved connection edits or default conflicts.
  const maybeAutoSaveModels = () => {
    const st = currentStatus();
    const sel = activeSelection();
    if (!editor || sel?.kind !== "provider" || !st) return;
    const saved = st.data.find((p) => p.id === sel.id);
    if (
      !hasUnsavedConnectionEdits(editor, saved, secretInput()) &&
      !conflictsWithDefault(editor, st) &&
      canFullCrud() &&
      !isControllerLocked() &&
      !saving()
    ) {
      void saveCurrentProvider();
    }
  };

  const handleDiscover = async () => {
    if (!editor || discovering() || providerFieldsDisabled(editor)) return;
    const owner = editor;
    const epoch = ++discoveryEpoch;
    const current = () => !disposed && epoch === discoveryEpoch && owner === editor;
    discovering.set(true);
    editorError.set("");
    probeError.set("");
    errorText.set("");
    try {
      const sel = activeSelection();
      const rawKey = secretInput().trim();
      const auth = editor.authentication;
      const params: Extract<WorkbenchProviderCommandParams, { operation: "discover" }> =
        sel?.kind === "provider" && !editor.dirty && !rawKey
          ? { operation: "discover", id: sel.id }
          : {
              operation: "discover",
              connection: {
                protocol: editor.draft.protocol,
                baseUrl: editor.draft.baseUrl,
                ...(editor.draft.apiKeyHeader ? { apiKeyHeader: editor.draft.apiKeyHeader } : {}),
                ...(editor.draft.apiVersion ? { apiVersion: editor.draft.apiVersion } : {}),
                credential:
                  auth === "none"
                    ? { kind: "none" }
                    : rawKey
                      ? { kind: "draft", value: rawKey }
                      : sel?.kind === "provider"
                        ? {
                            kind: "saved",
                            providerId: sel.id,
                            expectedRevision: editor.expectedRevision,
                          }
                        : { kind: "none" },
              },
            };
      const res = await controller.command(params);
      if (!current() || providerFieldsDisabled(owner)) return;

      const discoveredList = res.models.slice(0, MAX_DISCOVERED_MODELS);
      const key = sel?.kind === "provider" ? sel.id : sel?.kind === "preset" ? sel.defId : "draft";
      const knownDiscovered = discoveredIdsByProvider.get(key) ?? new Set<string>();
      for (const id of discoveredList) knownDiscovered.add(id);
      discoveredIdsByProvider.set(key, knownDiscovered);

      const st = currentStatus();
      const savedProvider = sel?.kind === "provider" ? st?.data.find((p) => p.id === sel.id) : undefined;
      const defId = savedProvider?.connection?.definitionId ?? (sel?.kind === "preset" ? sel.defId : "");
      const existingById = new Map(owner.draft.models.map((m) => [m.id, m]));
      const hadModels = owner.draft.models.length > 0;
      const smartDefaults = hadModels
        ? new Set<string>()
        : new Set(pickSmartDefaultModels(discoveredList, canonicalPresetId(defId), 6));

      // Preserve every existing model (manual models + user overrides), update missing context window only.
      const nextModels: EditableModel[] = owner.draft.models.map((existing) => {
        const discoveredParams =
          res.modelParameters && Object.hasOwn(res.modelParameters, existing.id)
            ? res.modelParameters[existing.id]
            : undefined;
        if (
          discoveredParams?.contextWindowTokens != null &&
          existing.reportedContextWindowTokens == null
        ) {
          return {
            ...existing,
            reportedContextWindowTokens: discoveredParams.contextWindowTokens,
          };
        }
        return existing;
      });

      let addedCount = 0;
      for (const id of discoveredList) {
        if (existingById.has(id)) continue;
        const discoveredParams =
          res.modelParameters && Object.hasOwn(res.modelParameters, id)
            ? res.modelParameters[id]
            : undefined;
        nextModels.push({
          id,
          enabled: smartDefaults.has(id),
          parameters: discoveredParams ? { ...discoveredParams } : {},
          ...(discoveredParams?.contextWindowTokens != null
            ? { reportedContextWindowTokens: discoveredParams.contextWindowTokens }
            : {}),
        });
        addedCount += 1;
      }

      owner.draft.models = nextModels;
      bumpEditor();
      savedNotice.set(
        addedCount > 0
          ? l(
              `Fetched ${discoveredList.length} models (${addedCount} new).`,
              `已获取 ${discoveredList.length} 个模型（新增 ${addedCount} 个）。`,
            )
          : l(
              `Catalog up to date (${discoveredList.length} models).`,
              `模型列表已是最新（共 ${discoveredList.length} 个）。`,
            ),
      );
      maybeAutoSaveModels();
    } catch (error) {
      if (current()) editorError.set(errMsg(error));
    } finally {
      if (current()) discovering.set(false);
    }
  };

  /**
   * Atomic 1-click setup for `On this computer` items:
   * 1) save (keyless server) or importLocalSource (env var / codex API key)
   * 2) discover models
   * 3) pickSmartDefaultModels (<= 6)
   * 4) save models
   * -> rollback via remove on failure!
   */
  const handleUseLocalSource = async (entry: LocalSourceEntry) => {
    const st = currentStatus();
    if (!st || !canFullCrud() || isControllerLocked() || saving() || settingUpLocalKey()) {
      return;
    }

    // Codex CLI OAuth-only detection (no API key): guide cleanly to ChatGPT Subscription sign-in.
    if ("source" in entry && entry.source === "codex-cli" && entry.providerId === "chatgpt-siwc") {
      requestSwitch({ kind: "chatgpt", codexHint: true });
      return;
    }

    const key = localSourceKey(entry);
    const def = findDefinitionFor(st.definitions, entry.providerId);
    if (!def) {
      errorText.set(l("Provider definition unavailable.", "未找到对应的供应商预设。"));
      return;
    }

    settingUpLocalKey.set(key);
    errorText.set("");
    editorError.set("");
    savedNotice.set("");

    let createdId: string | null = null;
    let latestRev = st.revision;
    const isServer = "source" in entry && entry.source === "server";

    try {
      // Step 1: Create provider (save keyless server OR importLocalSource for env/codex key)
      let afterCreate: WorkbenchProviderStatus;
      if (isServer) {
        const protocol = def.protocol === "responses" ? "responses" : "chatCompletions";
        afterCreate = (await controller.command({
          operation: "save",
          expectedRevision: latestRev,
          authentication: "none",
          provider: {
            name: def.name,
            baseUrl: def.baseUrl,
            protocol,
            enabled: true,
            models: [],
          },
        })) as WorkbenchProviderStatus;
      } else {
        const localSource = ("envVar" in entry ? entry.envVar : "codex-cli") as Extract<
          WorkbenchProviderCommandParams,
          { operation: "importLocalSource" }
        >["localSource"];
        afterCreate = (await controller.command({
          operation: "importLocalSource",
          expectedRevision: latestRev,
          localSource,
        })) as WorkbenchProviderStatus;
      }
      if (disposed) return;

      latestRev = afterCreate.revision;
      const existingIds = new Set(st.data.map((p) => p.id));
      const created =
        afterCreate.data.find((p) => !existingIds.has(p.id)) ??
        afterCreate.data.find((p) => canonicalPresetId(p.connection?.definitionId ?? p.id) === canonicalPresetId(def.id));
      if (!created) {
        throw new Error(l("Created provider was not returned by Host.", "服务未返回新创建的供应商。"));
      }
      createdId = created.id;

      // Step 2: Discover available models from the created provider
      const discovered = await controller.command({
        operation: "discover",
        id: createdId,
      });
      if (disposed) return;

      const discoveredList = discovered.models.slice(0, MAX_DISCOVERED_MODELS);
      if (discoveredList.length === 0 && created.models.length === 0) {
        throw new Error(l("No models discovered from this local source.", "未从该本地源发现可用模型。"));
      }

      // Step 3: Pick <= 6 smart default models
      const candidatePool =
        discoveredList.length > 0 ? discoveredList : created.models.map((m) => m.id);
      const picked = new Set(
        pickSmartDefaultModels(candidatePool, canonicalPresetId(def.id), 6),
      );
      const existingMap = new Map(created.models.map((m) => [m.id, m]));
      const finalModels: EditableModel[] =
        discoveredList.length > 0
          ? discoveredList.map((id) => {
              const existing = existingMap.get(id);
              const params =
                discovered.modelParameters && Object.hasOwn(discovered.modelParameters, id)
                  ? discovered.modelParameters[id]
                  : existing?.parameters ?? {};
              return {
                ...(existing ?? {}),
                id,
                enabled: picked.has(id),
                parameters: params,
                ...(params?.contextWindowTokens != null
                  ? { reportedContextWindowTokens: params.contextWindowTokens }
                  : {}),
              };
            })
          : created.models.map((m) => ({ ...m, enabled: picked.has(m.id) }));

      // Step 4: Save the selected models onto the newly created provider
      const protocol = created.protocol === "responses" ? "responses" : "chatCompletions";
      await controller.command({
        operation: "save",
        expectedRevision: latestRev,
        authentication: isServer ? "none" : "apiKey",
        provider: {
          id: createdId,
          name: created.name,
          baseUrl: created.baseUrl,
          protocol,
          enabled: true,
          models: finalModels,
          ...(created.parameters ? { parameters: created.parameters } : {}),
          ...(created.apiKeyHeader ? { apiKeyHeader: created.apiKeyHeader } : {}),
          ...(created.apiVersion ? { apiVersion: created.apiVersion } : {}),
        },
      });
      if (disposed) return;

      activeSelection.set({ kind: "provider", id: createdId });
      editor = null;
      savedNotice.set(
        l(
          `${def.name} enabled with ${picked.size} models.`,
          `已启用 ${def.name}（自动勾选 ${picked.size} 个模型）。`,
        ),
      );
      await load(false);
      void loadLocalSources();
      props.ctx.onModelsChanged?.();
      if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
    } catch (error) {
      // Step 5: Atomic rollback — remove partially created provider on failure
      if (createdId && !disposed) {
        try {
          await controller.command({
            operation: "remove",
            id: createdId,
            expectedRevision: latestRev,
          });
        } catch {
          // Best-effort rollback; surface original error below.
        }
        await load(false);
      }
      if (!disposed) {
        errorText.set(
          l(
            `Could not enable ${def.name}: ${errMsg(error)}`,
            `无法启用 ${def.name}：${errMsg(error)}`,
          ),
        );
      }
    } finally {
      if (!disposed) {
        settingUpLocalKey.set(null);
        bump();
      }
    }
  };

  const handleDuplicateInstance = async () => {
    const st = currentStatus();
    const sel = activeSelection();
    if (!st || !editor || sel?.kind !== "provider") return;
    const saved = st.data.find((p) => p.id === sel.id);
    if (!saved) return;
    const draft = duplicateProviderDraft(
      saved,
      st.data.map((p) => p.name),
    );
    const auth: "apiKey" | "none" =
      saved.connection?.authentication === "none" ? "none" : "apiKey";
    const defId = saved.connection?.definitionId ?? saved.id;

    if (auth === "none") {
      const ok = await runProviderCommand(
        {
          operation: "save",
          expectedRevision: st.revision,
          authentication: "none",
          provider: draft,
        },
        l("Duplicated provider instance.", "已复制供应商实例。"),
        async (res) => {
          const updated = res as WorkbenchProviderStatus;
          const oldIds = new Set(st.data.map((p) => p.id));
          const created = updated.data.find((p) => !oldIds.has(p.id));
          if (created) {
            editor = null;
            activeSelection.set({ kind: "provider", id: created.id });
          }
          savedNotice.set(l("Duplicated provider instance.", "已复制供应商实例。"));
          await load(false);
          props.ctx.onModelsChanged?.();
        },
      );
      if (ok) return;
    }

    // API-key providers require a key before Host allows saving a brand-new instance:
    // open the prefilled clone draft directly in the detail pane.
    requestSwitch({ kind: "clone", draft, auth, defId });
  };

  const handleAddCustomSubmit = async (payload: {
    draft: WorkbenchProviderDraft;
    authentication: "apiKey" | "none";
    apiKey?: string;
  }): Promise<boolean> => {
    const st = currentStatus();
    if (!st || !canFullCrud() || isControllerLocked()) return false;
    let createdId: string | undefined;
    const ok = await runProviderCommand(
      {
        operation: "save",
        expectedRevision: st.revision,
        provider: payload.draft,
        authentication: payload.authentication,
        ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
      },
      l("Custom provider added.", "已添加自定义供应商。"),
      async (res) => {
        const updated = res as WorkbenchProviderStatus;
        const oldIds = new Set(st.data.map((p) => p.id));
        createdId =
          updated.data.find((p) => !oldIds.has(p.id))?.id ??
          updated.data.find((p) => p.name === payload.draft.name)?.id;
        editor = null;
        if (createdId) activeSelection.set({ kind: "provider", id: createdId });
        savedNotice.set(l("Custom provider added.", "已添加自定义供应商。"));
        await load(false);
        props.ctx.onModelsChanged?.();
      },
    );
    return ok;
  };

  const subscriptionName = () => {
    const base =
      currentStatus()?.definitions.find((entry) => entry.id === "chatgpt-siwc")?.name || "ChatGPT";
    return l(`${base} (Subscription)`, `${base}（订阅）`);
  };

  const handleToggleReveal = async () => {
    if (!editor) return;
    if (secretInput().length > 0) {
      draftKeyVisible.set(!draftKeyVisible());
      return;
    }
    const sel = activeSelection();
    const nativeDesktop = props.ctx.nativeDesktop?.();
    if (!sel || sel.kind !== "provider") return;
    if (revealedKey()) {
      hidePreview();
      return;
    }
    if (!nativeDesktop) return;
    const myEpoch = ++uiRevealEpoch;
    revealingKey.set(true);
    editorError.set("");
    errorText.set("");
    try {
      await controller.reveal(sel.id, editor.expectedRevision, (apiKey) => {
        if (disposed || myEpoch !== uiRevealEpoch) return;
        revealedKey.set(apiKey);
      });
    } catch (error) {
      if (!disposed && myEpoch === uiRevealEpoch) editorError.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === uiRevealEpoch) revealingKey.set(false);
    }
  };

  const requestSwitch = (next: SwitchTarget) => {
    if (editor?.dirty) {
      hidePreview();
      stagedSwitchTarget = next;
      pendingSwitchTarget.set(next);
      return;
    }
    applySwitch(next);
  };

  const applySwitch = (next: SwitchTarget) => {
    selectionEpoch += 1;
    probeEpoch += 1;
    probing.set(false);
    probingModelId.set(null);
    const st = currentStatus();
    clearTransientSecret();
    errorText.set("");
    probeError.set("");
    savedNotice.set("");
    discoveryEpoch += 1;
    discovering.set(false);
    advancedExpanded.set(false);
    if (next.kind === "chatgpt" || next.kind === "empty") {
      editor = null;
      codexOauthHint.set(next.kind === "chatgpt" && Boolean(next.codexHint));
      activeSelection.set(next.kind === "empty" ? null : { kind: "chatgpt" });
      bumpEditor();
      return;
    }
    if (next.kind === "preset") {
      if (next.def.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
        return;
      }
      if (st) {
        openProviderEditor(next.def, st.revision, {
          isNew: true,
          prefillKey: next.prefillKey,
        });
      }
      return;
    }
    if (next.kind === "clone") {
      if (st) {
        openDraftEditor(next.draft, st.revision, next.auth, next.defId, true);
      }
      return;
    }
    const found = st?.data.find((p) => p.id === next.id);
    if (found && st) {
      if (found.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
      } else {
        openProviderEditor(found, st.revision, { isNew: false });
      }
    }
  };

  const handleCheckControllerPending = async () => {
    if (!controller.pending || controller.pending.sending) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const outcome = await controller.check();
      if (disposed) return;
      if (outcome === "accepted") {
        savedNotice.set(props.ctx.copy().unknownConfirmed);
        await load(false);
        if (props.ctx.onRefreshShell) {
          try {
            await props.ctx.onRefreshShell();
          } catch (refreshError) {
            errorText.set(errMsg(refreshError));
          }
        }
      } else if (outcome === "rejected") {
        errorText.set(props.ctx.copy().unknownRejected);
      } else {
        savedNotice.set(props.ctx.copy().unknownStillPending);
      }
    } catch (error) {
      if (!disposed) errorText.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const providerUnknowns = () =>
    Object.values(props.ctx.pendingUnknowns()).filter(
      (entry) => entry.method === "providers.command",
    );

  const isManualModel = (
    modelId: string,
    providerKey: string,
    def: WorkbenchProviderDefinition | undefined,
  ): boolean => {
    const manualSet = manualModelIdsByProvider.get(providerKey);
    if (manualSet?.has(modelId)) return true;
    const discoveredSet = discoveredIdsByProvider.get(providerKey);
    if (discoveredSet?.has(modelId)) return false;
    if (def && def.models.length > 0 && !def.models.some((m) => m.id === modelId)) {
      return true;
    }
    return false;
  };

  return (
    <View testID="settings.page.models" class="gap-3">
      {/* Consolidated High-Signal Banners */}
      {() => {
        void tick();
        const msg = props.ctx.reconcileMessage();
        const pending = controller.pending;
        const saved = savedNotice();
        const st = currentStatus();
        const groups = st ? providerGroups(st, searchQuery()) : null;
        const projectWarn = projectModelsWarning();
        const overrides = groups?.overrides ?? [];
        const combinedInfoParts: string[] = [];
        if (projectWarn) combinedInfoParts.push(projectWarn);
        if (overrides.length > 0) {
          combinedInfoParts.push(
            `${tr("CLI / Environment Overrides Active")}: ${overrides
              .map((o) => `${o.field} (${o.source})`)
              .join(" · ")}`,
          );
        }

        const hasAnyBanner =
          Boolean(msg) ||
          providerUnknowns().length > 0 ||
          Boolean(pending) ||
          combinedInfoParts.length > 0 ||
          Boolean(groups && groups.diagnostics.length > 0) ||
          Boolean(errorText()) ||
          Boolean(saved);

        if (!hasAnyBanner) return null;

        return (
          <View class="gap-2">
            {msg ? <SettingsNotice tone={msg.tone} message={msg.text} compact /> : null}

            {providerUnknowns().length > 0 ? (
              <PendingUnknownBannerList
                entries={providerUnknowns()}
                copy={props.ctx.copy()}
                onReconcile={(k) => void props.ctx.reconcileControl(k)}
              />
            ) : null}

            {pending ? (
              <SettingsNotice
                testID="settings.models.pendingLock"
                tone="warning"
                title={props.ctx.copy().unknownPendingTitle}
                message={tr(
                  "Pending {0} ({1}). Check original command receipt before making another change.",
                  pending.operation,
                  pending.method,
                )}
                action={
                  <Button
                    testID="settings.models.checkPending"
                    variant="outline"
                    size="sm"
                    disabled={pending.sending}
                    onPress={() => void handleCheckControllerPending()}
                  >
                    {pending.sending
                      ? props.ctx.copy().checkingStatus
                      : props.ctx.copy().checkStatus}
                  </Button>
                }
              />
            ) : null}

            {combinedInfoParts.length > 0 ? (
              <SettingsNotice
                testID={
                  projectWarn
                    ? "settings.models.projectDiagnostic"
                    : "settings.models.overridesNotice"
                }
                tone={projectWarn ? "warning" : "info"}
                compact
                message={combinedInfoParts.join(" · ")}
              />
            ) : null}

            {groups && groups.diagnostics.length > 0 ? (
              <SettingsNotice
                testID="settings.models.credentialDiagnostics"
                tone="warning"
                title={providerCopy(props.ctx.locale).vault}
                message={groups.diagnostics
                  .map((d) => `${statusText(d.id)}: ${statusText(d.message)}`)
                  .join(" ")}
                action={
                  <View class="flex-row flex-wrap gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.authorizeStorage"
                      disabled={!canFullCrud() || isControllerLocked() || saving()}
                      onPress={() =>
                        void runProviderCommand(
                          { operation: "authorizeStorage" },
                          tr("Credential storage authorization requested."),
                        )
                      }
                    >
                      {tr("Authorize")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.retryCredentialCheck"
                      disabled={listReader.state.kind === "loading"}
                      onPress={() => void load(true)}
                    >
                      {tr("Retry check")}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      testID="settings.models.resetStorage"
                      disabled={!canFullCrud() || isControllerLocked() || saving() || !st?.revision}
                      onPress={() => {
                        hidePreview();
                        confirmResetStorageOpen.set(true);
                      }}
                    >
                      {tr("Reset storage…")}
                    </Button>
                  </View>
                }
              />
            ) : null}

            {errorText() ? (
              <SettingsNotice testID="settings.models.error" tone="error" message={errorText()} />
            ) : null}

            {saved ? (
              <SettingsNotice
                testID="settings.models.saved"
                tone={typeof saved === "string" ? "success" : saved.tone}
                message={typeof saved === "string" ? saved : saved.message}
                compact
              />
            ) : null}
          </View>
        );
      }}

      {/* Zero-Enabled Quick Paste Card */}
      {() => {
        void tick();
        const st = currentStatus();
        const subSnap = currentSubSnapshot();
        if (!st) return null;
        const enabledCount =
          st.data.filter((p) => p.enabled !== false && p.id !== "chatgpt-siwc").length +
          (subSnap?.authenticated ? 1 : 0);
        if (enabledCount > 0) return null;

        const applyQuickPaste = () => {
          const rawKey = quickPasteKey().trim();
          const guessedId = guessProviderFromApiKeyPrefix(rawKey);
          const fresh = currentStatus();
          if (!rawKey || !guessedId || !fresh) return;
          const matchedConfigured = fresh.data.find(
            (p) =>
              canonicalPresetId(p.connection?.definitionId ?? p.id) ===
              canonicalPresetId(guessedId),
          );
          const matchedDef = findDefinitionFor(fresh.definitions, guessedId);
          if (matchedConfigured) {
            openProviderEditor(matchedConfigured, fresh.revision, {
              isNew: false,
              prefillKey: rawKey,
            });
          } else if (matchedDef) {
            openProviderEditor(matchedDef, fresh.revision, {
              isNew: true,
              prefillKey: rawKey,
            });
          }
          quickPasteKey.set("");
        };

        return (
          <SettingsGroup
            testID="settings.models.quickPaste"
            title={l("Quick start — paste an API key", "快速开始 — 粘贴 API 密钥")}
          >
            <View class="flex-row items-center gap-2 py-2.5">
              <Icon icon={KeyRound} size={14} class={iconClassFor(colorScheme(), "muted")} />
              <View class="flex-1 min-w-0">
                <Input
                  testID="settings.models.quickPaste.input"
                  size="sm"
                  masked
                  placeholder={l(
                    "Paste an OpenAI, OpenRouter, Gemini, or DeepSeek key…",
                    "粘贴 OpenAI、OpenRouter、Gemini 或 DeepSeek 密钥…",
                  )}
                  value={quickPasteKey()}
                  onChange={(e) => quickPasteKey.set(e.value)}
                />
              </View>
              {() => {
                const guessedId = guessProviderFromApiKeyPrefix(quickPasteKey());
                const fresh = currentStatus();
                const matchedDef =
                  guessedId && fresh ? findDefinitionFor(fresh.definitions, guessedId) : undefined;
                const matchedConfigured =
                  guessedId && fresh
                    ? fresh.data.find(
                        (p) =>
                          canonicalPresetId(p.connection?.definitionId ?? p.id) ===
                          canonicalPresetId(guessedId),
                      )
                    : undefined;
                return (
                  <View class="flex-row items-center gap-2 shrink-0">
                    {matchedDef || matchedConfigured ? (
                      <Badge testID="settings.models.quickPaste.match" variant="secondary">
                        {matchedConfigured?.name ?? matchedDef?.name ?? ""}
                      </Badge>
                    ) : null}
                    <Button
                      variant="default"
                      size="sm"
                      testID="settings.models.quickPaste.apply"
                      disabled={!canFullCrud() || (!matchedDef && !matchedConfigured)}
                      onPress={applyQuickPaste}
                    >
                      {l("Configure", "配置")}
                    </Button>
                  </View>
                );
              }}
            </View>
          </SettingsGroup>
        );
      }}

      {/* Approved Option A: Two-Column Grouped Master-Detail Workbench */}
      <View testID="settings.models.workbench" class="flex-row gap-4 items-start">
        {/* LEFT COLUMN (~240pt): Search + `+` button + 3 explicit groups */}
        <View
          testID="settings.models.leftRail"
          class="w-[240px] shrink-0 gap-2 pr-2 border-r border-border"
        >
          <View class="flex-row items-center gap-1.5">
            <View class="flex-1 min-w-0">
              <SettingsSearchInput
                testID="settings.models.search"
                size="sm"
                accessibilityLabel={l("Search providers...", "搜索供应商…")}
                placeholder={l("Search providers...", "搜索供应商…")}
                value={searchQuery()}
                onChange={(e) => searchQuery.set(e.value)}
              />
            </View>
            <Button
              variant="outline"
              size="sm"
              iconOnly
              testID="settings.models.addProvider"
              accessibilityLabel={l("Add Custom Provider", "添加自定义供应商")}
              disabled={!canFullCrud() || isControllerLocked() || saving() || !currentStatus()}
              onPress={() => {
                hidePreview();
                addCustomOpen.set(true);
              }}
            >
              <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "default")} />
            </Button>
            <Button
              testID="settings.models.refresh"
              variant="ghost"
              size="sm"
              iconOnly
              accessibilityLabel={props.ctx.copy().refresh}
              disabled={listReader.state.kind === "loading" || saving()}
              onPress={() => {
                void load(true);
                void refreshSubscription(true);
                void loadLocalSources();
              }}
            >
              <Icon icon={RefreshCw} size={13} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          </View>

          {() => {
            void tick();
            void editorVersion();
            const st = currentStatus();
            const subSnap = currentSubSnapshot();
            const sel = activeSelection();
            const query = searchQuery().trim().toLowerCase();

            if (listReader.state.kind === "loading" && !st) {
              return (
                <View class="flex-row items-center gap-2 p-2">
                  <Spinner size="sm" />
                  <Text class="text-xs text-muted-foreground">{props.ctx.copy().loading}</Text>
                </View>
              );
            }

            if (!st) {
              return (
                <Text class="text-xs text-muted-foreground px-2 py-2">
                  {props.ctx.copy().emptyList}
                </Text>
              );
            }

            const matchesText = (haystack: string) =>
              !query || haystack.toLowerCase().includes(query);

            const configuredNonSub = st.data.filter((p) => p.id !== "chatgpt-siwc");
            const enabledConfigured = configuredNonSub.filter(
              (p) =>
                p.enabled !== false &&
                matchesText([p.id, p.name, p.baseUrl, ...p.models.map((m) => m.id)].join(" ")),
            );
            const disabledConfigured = configuredNonSub.filter(
              (p) =>
                p.enabled === false &&
                matchesText([p.id, p.name, p.baseUrl, ...p.models.map((m) => m.id)].join(" ")),
            );

            const chatgptSignedIn = Boolean(subSnap?.authenticated);
            const chatgptLabel = subscriptionName();
            const chatgptMatches = matchesText(`chatgpt subscription chatgpt-siwc ${chatgptLabel}`);
            const subStatus = resolveSubscriptionStatus(subReader, subController, props.ctx.locale);

            const enabledCanonicalIds = new Set(
              configuredNonSub
                .filter((p) => p.enabled !== false)
                .map((p) => canonicalPresetId(p.connection?.definitionId ?? p.id)),
            );
            if (chatgptSignedIn) enabledCanonicalIds.add("chatgpt-siwc");

            // Local sources (`On this computer`): exclude providers already enabled
            const visibleLocalSources = localSources().filter((entry) => {
              const canon = canonicalPresetId(entry.providerId);
              if (enabledCanonicalIds.has(canon)) return false;
              const def = findDefinitionFor(st.definitions, entry.providerId);
              const label = `${def?.name ?? entry.providerId} ${"envVar" in entry ? entry.envVar : entry.source}`;
              return matchesText(label);
            });

            // Remaining built-in presets (exclude already configured canonical IDs, custom-compatible, chatgpt-siwc)
            const configuredCanonicalIds = new Set(
              configuredNonSub.map((p) => canonicalPresetId(p.connection?.definitionId ?? p.id)),
            );
            const unconfiguredPresets = st.definitions.filter((d) => {
              if (d.id === "custom-compatible" || d.id === "chatgpt-siwc") return false;
              if (configuredCanonicalIds.has(canonicalPresetId(d.id))) return false;
              return matchesText(`${d.id} ${d.name} ${d.subtitle ?? ""} ${d.baseUrl}`);
            });

            const enabledGroupCount = enabledConfigured.length + (chatgptSignedIn && chatgptMatches ? 1 : 0);
            const providersGroupCount =
              disabledConfigured.length +
              (!chatgptSignedIn && chatgptMatches ? 1 : 0) +
              unconfiguredPresets.length;

            if (enabledGroupCount === 0 && visibleLocalSources.length === 0 && providersGroupCount === 0) {
              return (
                <Text testID="settings.models.emptySearch" class="text-xs text-muted-foreground px-2 py-2">
                  {props.ctx.copy().models.noMatches}
                </Text>
              );
            }

            return (
              <View class="gap-2">
                {/* Group 1: Enabled */}
                {enabledGroupCount > 0 ? (
                  <View testID="settings.models.group.enabled" class="gap-0.5">
                    <ProviderGroupHeader title={l("Enabled", "已启用")} />
                    {enabledConfigured.map((p) => {
                      const isSelected = sel?.kind === "provider" && sel.id === p.id;
                      const stInfo = resolveProviderStatus(p, st, {
                        probing: isSelected && probing(),
                        saving: isSelected && saving(),
                        locale: props.ctx.locale,
                      });
                      const showStar = isCustomOrClonedProvider(p, st.data, st.definitions);
                      return (
                        <ProviderListItem
                          testID={`settings.models.provider.${p.id}`}
                          iconUri={providerBrandIcon(p)}
                          iconTestID={`settings.models.providerBadge.${p.id}`}
                          name={p.name || p.id}
                          selected={isSelected}
                          statusKind={stInfo.kind}
                          statusLabel={stInfo.label}
                          customBadge={showStar}
                          badgeTestID={`settings.models.customBadge.${p.id}`}
                          onSelect={() => requestSwitch({ kind: "provider", id: p.id })}
                        />
                      );
                    })}
                    {chatgptSignedIn && chatgptMatches ? (
                      <ProviderListItem
                        testID="settings.models.chatgptEntry"
                        iconUri={providerBrandIcon("chatgpt-siwc")}
                        iconTestID="settings.models.providerBadge.chatgpt-siwc"
                        name={chatgptLabel}
                        selected={sel?.kind === "chatgpt"}
                        statusKind={subStatus.kind}
                        statusLabel={subStatus.label}
                        onSelect={() => requestSwitch({ kind: "chatgpt" })}
                      />
                    ) : null}
                  </View>
                ) : null}

                {/* Group 2: On this computer */}
                {visibleLocalSources.length > 0 ? (
                  <View testID="settings.models.group.local" class="gap-1">
                    <ProviderGroupHeader title={l("On this computer", "本机已检测到")} />
                    {visibleLocalSources.map((entry) => {
                      const key = localSourceKey(entry);
                      const def = findDefinitionFor(st.definitions, entry.providerId);
                      const isCodexOauth =
                        "source" in entry &&
                        entry.source === "codex-cli" &&
                        entry.providerId === "chatgpt-siwc";
                      const sourceLabel =
                        "envVar" in entry
                          ? entry.envVar
                          : entry.source === "codex-cli"
                            ? isCodexOauth
                              ? l("Codex CLI · OAuth", "Codex CLI · 订阅登录")
                              : l("Codex CLI · API Key", "Codex CLI · 密钥")
                            : l("Local server", "本地服务");
                      const displayName = isCodexOauth
                        ? chatgptLabel
                        : def?.name ?? entry.providerId;
                      return (
                        <LocalSourceRow
                          testID={`settings.models.local.${key}`}
                          useTestID={`settings.models.localUse.${key}`}
                          iconUri={providerBrandIcon(entry.providerId)}
                          name={displayName}
                          sourceLabel={sourceLabel}
                          useLabel={isCodexOauth ? l("Sign in", "登录") : l("Use", "使用")}
                          busy={settingUpLocalKey() === key}
                          disabled={!canFullCrud() || isControllerLocked() || saving() || Boolean(settingUpLocalKey())}
                          onUse={() => void handleUseLocalSource(entry)}
                        />
                      );
                    })}
                  </View>
                ) : null}

                {/* Group 3: Providers (remaining presets + signed-out ChatGPT + disabled configured providers) */}
                {providersGroupCount > 0 ? (
                  <View testID="settings.models.group.providers" class="gap-0.5">
                    <ProviderGroupHeader title={l("Providers", "供应商")} />
                    {!chatgptSignedIn && chatgptMatches ? (
                      <ProviderListItem
                        testID="settings.models.chatgptEntry"
                        iconUri={providerBrandIcon("chatgpt-siwc")}
                        iconTestID="settings.models.providerBadge.chatgpt-siwc"
                        name={chatgptLabel}
                        selected={sel?.kind === "chatgpt"}
                        statusKind={subStatus.kind === "ready" ? "ready" : undefined}
                        statusLabel={subStatus.label}
                        onSelect={() => requestSwitch({ kind: "chatgpt" })}
                      />
                    ) : null}
                    {disabledConfigured.map((p) => {
                      const isSelected = sel?.kind === "provider" && sel.id === p.id;
                      const stInfo = resolveProviderStatus(p, st, {
                        probing: isSelected && probing(),
                        saving: isSelected && saving(),
                        locale: props.ctx.locale,
                      });
                      const showStar = isCustomOrClonedProvider(p, st.data, st.definitions);
                      return (
                        <ProviderListItem
                          testID={`settings.models.provider.${p.id}`}
                          iconUri={providerBrandIcon(p)}
                          iconTestID={`settings.models.providerBadge.${p.id}`}
                          name={p.name || p.id}
                          selected={isSelected}
                          statusKind={stInfo.kind}
                          statusLabel={stInfo.label}
                          customBadge={showStar}
                          badgeTestID={`settings.models.customBadge.${p.id}`}
                          onSelect={() => requestSwitch({ kind: "provider", id: p.id })}
                        />
                      );
                    })}
                    {unconfiguredPresets.map((def) => {
                      const isSelected =
                        sel?.kind === "preset" && !sel.isClone && sel.defId === def.id;
                      return (
                        <ProviderListItem
                          testID={`settings.models.preset.${def.id}`}
                          iconUri={providerBrandIcon(def)}
                          iconTestID={`settings.models.providerBadge.${def.id}`}
                          name={def.name}
                          selected={isSelected}
                          onSelect={() => requestSwitch({ kind: "preset", def })}
                        />
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          }}
        </View>

        {/* RIGHT DETAIL PANE */}
        <View testID="settings.models.detailPane" class="flex-1 min-w-0 gap-4">
          {() => {
            if (activeSelection()?.kind === "chatgpt") {
              return (
                <ChatGPTSubscriptionSection
                  title={subscriptionName}
                  ctx={props.ctx}
                  controller={() => subController}
                  reader={() => subReader}
                  tick={tick}
                  canWrite={canFullCrud}
                  codexOauthHint={codexOauthHint}
                  onRefresh={refreshSubscription}
                  onChanged={() => {
                    props.ctx.onModelsChanged?.();
                    void load(false);
                  }}
                />
              );
            }

            return (
              <View class="gap-4">
                {() => {
                  void tick();
                  void editorVersion();
                  const scheme = colorScheme();
                  const st = currentStatus();
                  const sel = activeSelection();

                  if (!sel || sel.kind === "chatgpt" || !editor || !st) {
                    return (
                      <View class="py-8 items-center justify-center">
                        <Text class="text-xs text-muted-foreground">
                          {l(
                            "Select a provider on the left to configure keys and models.",
                            "在左侧选择一个供应商以配置密钥和模型。",
                          )}
                        </Text>
                      </View>
                    );
                  }

            const ed = editor;
            const isNew = sel.kind === "preset";
            const savedProvider =
              sel.kind === "provider" ? st.data.find((p) => p.id === sel.id) : undefined;
            const def = findDefinitionFor(
              st.definitions,
              savedProvider ?? (sel.kind === "preset" ? sel.defId : sel.id),
            );
            const providerKey = savedProvider?.id ?? (sel.kind === "preset" ? sel.defId : "draft");
            const isCustomOrClone = savedProvider
              ? isCustomOrClonedProvider(savedProvider, st.data, st.definitions)
              : sel.kind === "preset" && Boolean(sel.isClone);
            const statusInfo = savedProvider
              ? resolveProviderStatus(savedProvider, st, {
                  probing: probing(),
                  saving: saving(),
                  locale: props.ctx.locale,
                })
              : {
                  kind: (ed.authentication === "none" ? "ready" : "needs_key") as "ready" | "needs_key",
                  label:
                    ed.authentication === "none"
                      ? l("Not enabled", "未启用")
                      : l("Needs key", "需配置密钥"),
                };
            const storedKey = Boolean(
              savedProvider &&
                !st.credentialErrors?.[savedProvider.id] &&
                st.credentialStates?.[savedProvider.id] === "available" &&
                (st.credentialSources?.[savedProvider.id] ?? savedProvider.connection?.credentialSource) === "stored",
            );
            const locked = isControllerLocked();
            const writable = canFullCrud();
            const nativeDesktop = props.ctx.nativeDesktop?.();
            const conflict = conflictsWithDefault(ed, st);
            const providerDisabled = ed.draft.enabled === false;
            const fieldsDisabled = providerFieldsDisabled(ed);
            const canRevealStored = Boolean(
              nativeDesktop &&
                !isNew &&
                savedProvider &&
                ed.authentication === "apiKey" &&
                props.ctx.host.localSettings,
            );
            const canReveal = () =>
              Boolean(ed.authentication === "apiKey" && (secretInput().length > 0 || canRevealStored));
            const isKeyShown = () =>
              Boolean(revealedKey() || (secretInput().length > 0 && draftKeyVisible()));
            const isDirty = () => {
              void fieldVersion();
              return secretInput().length > 0 || ed.dirty;
            };
            const combinedError = () => editorError() || probeError();

            // Frozen model order (using pure helper from client-ts)
            const frozenIds = computeFrozenModelOrder(ed.draft.models, frozenOrderSnapshot);
            const byId = new Map(ed.draft.models.map((m) => [m.id, m]));
            const orderedModels = frozenIds
              .map((id) => byId.get(id))
              .filter((m): m is EditableModel => Boolean(m));
            const getVisibleModels = () => {
              const localFilter = modelSearch().trim().toLowerCase();
              return localFilter
                ? orderedModels.filter((m) =>
                    `${m.id} ${m.displayName ?? ""}`.toLowerCase().includes(localFilter),
                  )
                : orderedModels;
            };
            const enabledCount = ed.draft.models.filter((m) => m.enabled !== false).length;

            const handleBulkToggle = (mode: "selectAll" | "invert") => {
              if (fieldsDisabled) return;
              const visibleIdSet = new Set(getVisibleModels().map((m) => m.id));
              ed.draft.models = applyScopedBulkToggle(
                ed.draft.models,
                visibleIdSet,
                mode,
                MAX_ENABLED_MODELS,
              );
              bumpEditor();
              maybeAutoSaveModels();
            };

            const handleHeaderToggleEnabled = (checked: boolean) => {
              if (!checked) {
                hidePreview();
                discoveryEpoch += 1;
                discovering.set(false);
              }
              ed.draft.enabled = checked;
              bumpEditor();
              // For a saved provider without unsaved credential/connection edits and without default conflict, persist immediately.
              if (
                savedProvider &&
                secretInput().length === 0 &&
                !ed.credentialsChanged &&
                !conflictsWithDefault(ed, st) &&
                writable &&
                !locked &&
                !saving()
              ) {
                void saveCurrentProvider();
              }
            };

            const subtitle =
              def?.subtitle ||
              extractHost(ed.draft.baseUrl) ||
              (isCustomOrClone ? l("Custom instance", "自定义实例") : "");

            return (
              <View class="gap-4">
                {/* Right Pane Header */}
                <View
                  testID="settings.models.detailHeader"
                  class="flex-row items-center justify-between gap-3"
                >
                  <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                    <View class="w-8 h-8 rounded-md border border-border bg-surface items-center justify-center shrink-0">
                      <Icon
                        testID={`settings.models.providerIcon.${providerKey}`}
                        icon={providerBrandIcon(savedProvider ?? def ?? ed.draft.id)}
                        size={18}
                        class={iconClassFor(scheme, providerDisabled ? "muted" : "default")}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Text class="text-sm font-semibold text-foreground truncate">
                          {() => {
                            void fieldVersion();
                            return ed.draft.name || providerKey;
                          }}
                        </Text>
                        {isCustomOrClone ? (
                          <Text
                            testID="settings.models.detailCustomBadge"
                            class="text-xs font-semibold text-muted-foreground shrink-0"
                          >
                            {"*"}
                          </Text>
                        ) : null}
                        <StatusIndicator
                          testID={`settings.models.status.${providerKey}`}
                          kind={statusInfo.kind}
                          label={statusInfo.label}
                        />
                      </View>
                      {subtitle ? (
                        <Text
                          testID="settings.models.detailSubtitle"
                          class="text-xs text-muted-foreground truncate"
                        >
                          {subtitle}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  <View class="flex-row items-center gap-2 shrink-0">
                    <TestConnectionControl
                      models={() => ed.draft.models}
                      dirty={isDirty}
                      probing={probing}
                      disabled={() =>
                        fieldsDisabled ||
                        locked ||
                        saving() ||
                        (isNew && !isDirty()) ||
                        ed.draft.models.length === 0
                      }
                      locale={props.ctx.locale}
                      onProbeModel={(mid) => void handleProbe(mid)}
                      onSaveAndTest={() => void handleSaveAndTest()}
                    />
                    <SettingsSwitch
                      testID="settings.models.editor.enabled"
                      accessibilityLabel={l("Enable provider", "启用供应商")}
                      size="sm"
                      checked={!isNew && ed.draft.enabled !== false}
                      disabled={!writable || locked || isNew}
                      onChange={(e) => handleHeaderToggleEnabled(e.checked)}
                    />
                  </View>
                </View>

                {statusInfo.errorDetail ? (
                  <SettingsNotice
                    testID="settings.models.providerError"
                    tone="error"
                    compact
                    message={statusInfo.errorDetail}
                  />
                ) : null}

                {/* Connection Inset Card + Collapsible Advanced Section */}
                <ProviderConnectionEditor
                  editor={ed}
                  definition={def}
                  isNew={isNew}
                  isCustomOrClone={isCustomOrClone}
                  storedKey={storedKey}
                  fieldsDisabled={fieldsDisabled}
                  providerDisabled={providerDisabled}
                  writable={writable}
                  locked={locked}
                  saving={saving()}
                  hasConflict={Boolean(conflict)}
                  conflictModelId={conflict?.modelId}
                  canClearDefault={Boolean(
                    writable && !locked && !saving() && st.revision === ed.expectedRevision,
                  )}
                  fieldVersion={fieldVersion}
                  isDirty={isDirty}
                  secretInput={secretInput}
                  revealedKey={revealedKey}
                  revealingKey={revealingKey}
                  draftKeyVisible={draftKeyVisible}
                  canReveal={canReveal}
                  isKeyShown={isKeyShown}
                  editorError={combinedError}
                  probeStatus={probeStatus}
                  locale={props.ctx.locale}
                  externalOpener={props.ctx.externalOpener}
                  onFieldChange={() => fieldVersion.update((v) => v + 1)}
                  onStructureChange={() => bumpEditor()}
                  onSecretChange={(val) => {
                    if (revealedKey() || revealingKey()) hidePreview();
                    if (val.length === 0 && draftKeyVisible()) draftKeyVisible.set(false);
                    ed.credentialsChanged = val.length > 0;
                    secretInput.set(val);
                  }}
                  onSecretBlur={() => {
                    if (disposed || ed !== editor) return;
                    if (revealedKey() || revealingKey() || draftKeyVisible()) hidePreview();
                  }}
                  onToggleReveal={() => void handleToggleReveal()}
                  onClearDefault={() => void clearConflictingDefault(ed)}
                  onDiscard={() => {
                    discoveryEpoch += 1;
                    discovering.set(false);
                    ed.discard();
                    editorError.set("");
                    probeError.set("");
                    clearTransientSecret();
                    bumpEditor();
                  }}
                  onSave={() => void saveCurrentProvider()}
                  onDuplicate={() => void handleDuplicateInstance()}
                  onDeleteProvider={() => {
                    hidePreview();
                    stagedDeleteMode = "remove";
                    confirmDeleteMode.set("remove");
                  }}
                  onAuthChange={(auth) => {
                    ed.authentication = auth;
                    if (auth === "none") clearTransientSecret();
                    bumpEditor();
                  }}
                  advancedOpen={() => advancedExpanded()}
                  onToggleAdvanced={() => advancedExpanded.set(!advancedExpanded())}
                />

                {/* Models Section */}
                <SettingsGroup
                  testID="settings.models.modelsSection"
                  title={l("Models", "模型")}
                >
                  <View class={providerDisabled ? "gap-2 py-2.5 opacity-55" : "gap-2 py-2.5"}>
                    {/* Models Toolbar: Filter + Fetch models + Add model */}
                    <View class="flex-row flex-wrap items-center gap-2">
                      <View class="flex-1 min-w-[140px]">
                        <SettingsSearchInput
                          testID="settings.models.modelSearch"
                          size="sm"
                          disabled={providerDisabled}
                          accessibilityLabel={l("Filter models…", "筛选模型…")}
                          placeholder={l("Filter models…", "筛选模型…")}
                          value={modelSearch()}
                          onChange={(e) => modelSearch.set(e.value)}
                        />
                      </View>
                      <Button
                        variant="outline"
                        size="sm"
                        testID="settings.models.discover"
                        disabled={discovering() || fieldsDisabled}
                        onPress={() => void handleDiscover()}
                      >
                        {discovering() ? (
                          <Spinner size="xs" />
                        ) : (
                          <Icon icon={RefreshCw} size={13} class={iconClassFor(scheme, "muted")} />
                        )}
                        {discovering() ? l("Fetching…", "获取中…") : l("Fetch models", "获取模型")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        testID="settings.models.addModel"
                        disabled={fieldsDisabled}
                        onPress={() => {
                          hidePreview();
                          modelEditorTarget.set({
                            model: {
                              id: "",
                              enabled: true,
                              capabilities: { tools: true, vision: false, reasoning: false },
                              parameters: {},
                            },
                          });
                        }}
                      >
                        <Icon icon={Plus} size={13} class={iconClassFor(scheme, "muted")} />
                        {l("Add model", "添加模型")}
                      </Button>
                    </View>

                    {/* Subbar + Models List (fine-grained reactive on modelSearch so typing never blurs search input) */}
                    {() => {
                      const visibleModels = getVisibleModels();
                      return (
                        <View class="gap-2">
                          <View
                            testID="settings.models.modelsSubbar"
                            class="flex-row items-center justify-between gap-2"
                          >
                            <Text
                              testID="settings.models.modelCountSummary"
                              class="text-[11px] text-muted-foreground"
                            >
                              {l(
                                `${enabledCount} / ${ed.draft.models.length} enabled (cap ${MAX_ENABLED_MODELS})`,
                                `已启用 ${enabledCount} / ${ed.draft.models.length}（上限 ${MAX_ENABLED_MODELS}）`,
                              )}
                            </Text>
                            <View class="flex-row items-center gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                testID="settings.models.bulkSelectAll"
                                disabled={fieldsDisabled || visibleModels.length === 0}
                                onPress={() => handleBulkToggle("selectAll")}
                              >
                                {l("Select all", "全选")}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                testID="settings.models.bulkInvert"
                                disabled={fieldsDisabled || visibleModels.length === 0}
                                onPress={() => handleBulkToggle("invert")}
                              >
                                {l("Invert", "反选")}
                              </Button>
                            </View>
                          </View>

                          <Separator />

                          {visibleModels.length === 0 ? (
                            <Text class="text-xs py-2 text-muted-foreground">
                              {modelSearch()
                                ? l("No matching models.", "无匹配模型。")
                                : tr("No models configured for this provider.")}
                            </Text>
                          ) : (
                            <View>
                              {visibleModels.map((m, idx) => (
                                <ModelRow
                                  model={m}
                                  divider={idx > 0}
                                  disabled={fieldsDisabled}
                                  isManual={isManualModel(m.id, providerKey, def)}
                                  testing={probingModelId() === m.id}
                                  testResult={modelProbeResults()[m.id] ?? null}
                                  canTest={!isNew && !isDirty() && !probing() && !locked}
                                  onTest={() => void handleProbe(m.id)}
                                  onToggle={() => {
                                    ed.changeModel(m.id, "toggle");
                                    bumpEditor();
                                    maybeAutoSaveModels();
                                  }}
                                  onEdit={() => {
                                    hidePreview();
                                    modelEditorTarget.set({ model: { ...m }, previousId: m.id });
                                  }}
                                />
                              ))}
                            </View>
                          )}
                        </View>
                      );
                    }}
                  </View>
                </SettingsGroup>
              </View>
            );
                }}
              </View>
            );
          }}
        </View>
      </View>

      {/* Add Custom Provider Modal */}
      <AddCustomProviderDialog
        open={addCustomOpen}
        locale={props.ctx.locale}
        saving={saving}
        onSubmit={handleAddCustomSubmit}
        onClose={() => addCustomOpen.set(false)}
      />

      {/* Model Editor Dialog (Add / Edit / Move / Remove) */}
      <ModelEditorDialog
        open={() => modelEditorTarget() !== null}
        initial={modelEditorTarget}
        others={() => editor?.draft.models ?? []}
        canMoveUp={() => {
          const prevId = modelEditorTarget()?.previousId;
          if (!prevId || !editor) return false;
          return editor.draft.models.findIndex((m) => m.id === prevId) > 0;
        }}
        canMoveDown={() => {
          const prevId = modelEditorTarget()?.previousId;
          if (!prevId || !editor) return false;
          const idx = editor.draft.models.findIndex((m) => m.id === prevId);
          return idx >= 0 && idx < editor.draft.models.length - 1;
        }}
        onMoveUp={(id) => {
          if (!editor) return;
          editor.changeModel(id, "up");
          captureFrozenOrder(editor.draft.models);
          bumpEditor();
          modelEditorTarget.set(null);
          maybeAutoSaveModels();
        }}
        onMoveDown={(id) => {
          if (!editor) return;
          editor.changeModel(id, "down");
          captureFrozenOrder(editor.draft.models);
          bumpEditor();
          modelEditorTarget.set(null);
          maybeAutoSaveModels();
        }}
        onRemove={(id) => {
          if (!editor) return;
          editor.changeModel(id, "remove");
          bumpEditor();
          modelEditorTarget.set(null);
          maybeAutoSaveModels();
        }}
        onSave={(validated, previousId) => {
          if (editor) {
            const sel = activeSelection();
            const key =
              sel?.kind === "provider" ? sel.id : sel?.kind === "preset" ? sel.defId : "draft";
            if (!previousId) {
              const set = manualModelIdsByProvider.get(key) ?? new Set<string>();
              set.add(validated.id);
              manualModelIdsByProvider.set(key, set);
            }
            editor.put(validated, previousId);
            bumpEditor();
            modelEditorTarget.set(null);
            maybeAutoSaveModels();
          } else {
            modelEditorTarget.set(null);
          }
        }}
        onClose={() => modelEditorTarget.set(null)}
      />

      {/* Dirty Draft Switch Confirmation */}
      <AlertDialog
        open={pendingSwitchTarget() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) pendingSwitchTarget.set(null);
        }}
      >
        <AlertDialogContent testID="settings.models.dirtySwitchDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Discard unsaved provider changes?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("You have unsaved changes in the current provider editor. Discard them to switch?")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => pendingSwitchTarget.set(null)}>
              {tr("Stay")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.dirtySwitchConfirm"
              onPress={() => {
                const next = pendingSwitchTarget() ?? stagedSwitchTarget;
                stagedSwitchTarget = null;
                pendingSwitchTarget.set(null);
                if (next) applySwitch(next);
              }}
            >
              {tr("Discard & Switch")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Provider Confirmation */}
      <AlertDialog
        open={confirmDeleteMode() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) confirmDeleteMode.set(null);
        }}
      >
        <AlertDialogContent testID="settings.models.deleteConfirmDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Delete Provider?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("This removes the provider configuration and saved credentials from Host storage.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmDeleteMode.set(null)}>
              {tr("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.deleteConfirm"
              onPress={() => {
                const mode = confirmDeleteMode() ?? stagedDeleteMode;
                stagedDeleteMode = null;
                const sel = activeSelection();
                const st = currentStatus();
                confirmDeleteMode.set(null);
                if (!mode || sel?.kind !== "provider" || !st?.revision) return;
                void runProviderCommand(
                  { operation: mode, id: sel.id, expectedRevision: st.revision },
                  tr("Provider deleted."),
                  async () => {
                    editor = null;
                    activeSelection.set(null);
                    clearTransientSecret();
                    savedNotice.set(tr("Provider deleted."));
                    await load(false);
                    props.ctx.onModelsChanged?.();
                    if (props.ctx.onRefreshShell) {
                      try {
                        await props.ctx.onRefreshShell();
                      } catch (refreshError) {
                        errorText.set(errMsg(refreshError));
                      }
                    }
                  },
                );
              }}
            >
              {tr("Delete Provider")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reset Credential Storage Confirmation */}
      <AlertDialog
        open={confirmResetStorageOpen()}
        onOpenChange={(ev) => {
          if (!ev.open) confirmResetStorageOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.models.resetStorageDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Reset Credential Storage?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("All stored provider API keys will be cleared and must be re-entered.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmResetStorageOpen.set(false)}>
              {tr("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.resetStorageConfirm"
              onPress={() => {
                hidePreview();
                const st = currentStatus();
                confirmResetStorageOpen.set(false);
                if (!st?.revision) return;
                void runProviderCommand(
                  { operation: "resetStorage", expectedRevision: st.revision },
                  tr("Credential storage reset."),
                );
              }}
            >
              {tr("Confirm Reset")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}

export { ModelsPage as ProvidersPage };
