import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { Plus, RefreshCw } from "nsh-icon-lucide";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Spinner,
} from "nsh-longbridge";
import type {
  WorkbenchProviderCommandParams,
  WorkbenchProviderConfig,
  WorkbenchProviderDefinition,
  WorkbenchProviderStatus,
} from "../../../../client-ts/generated/host-protocol";
import {
  SettingsGroup,
  SettingsNotice,
  SettingsSearchInput,
} from "../../../components/settings-kit";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import {
  ModelsController,
  ProviderEditor,
  SettingsReader,
  providerApplyNotice,
  providerDraft,
  providerGroups,
  type EditableModel,
  type NativeSettingsProjectItem,
  type SettingsTarget,
} from "../settingsController";
import { ChatGPTSubscriptionSection } from "./ChatGPTSubscriptionSection";
import {
  PendingUnknownBannerList,
  type SharedSettingsPageContext,
} from "./GeneralAndAppearancePages";
import { ModelEditorDialog, ModelRow } from "./ModelRow";
import { ProviderCard, resolveProviderStatus } from "./ProviderCard";
import {
  DiscoveredModelsDialog,
  ProviderConnectionEditor,
  ProviderTemplatePickerDialog,
  providerCopy,
} from "./ProviderConnectionEditor";

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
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
  if ((ed.draft.enabled !== false) !== (saved.enabled !== false)) return true;
  return false;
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
  const listReader = new SettingsReader<WorkbenchProviderStatus>();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);

  const searchQuery = signal("");
  const modelSearch = signal("");
  const activeSelection = signal<
    { kind: "provider"; id: string } | { kind: "new"; templateName: string } | { kind: "chatgpt" } | null
  >(props.initialView === "chatgpt" ? { kind: "chatgpt" } : null);
  const configureExpanded = signal(false);
  const advancedExpanded = signal(false);

  let editor: ProviderEditor | null = null;
  const editorVersion = signal(0);
  // 输入时仅刷新标题、字段和保存状态，重建整个编辑器会让输入框在首字符后失焦。
  const fieldVersion = signal(0);
  const bumpEditor = () => editorVersion.set(editorVersion() + 1);

  // 临时凭据输入（绝不写持久化 Store 或日志，切页/失焦/卸载自动清空并调用 controller.hide()）
  const secretInput = signal("");
  const revealedKey = signal("");
  const revealingKey = signal(false);

  const templatePickerOpen = signal(false);
  type SavedSelection = { kind: "provider"; id: string } | { kind: "chatgpt" };
  type SwitchTarget =
    | SavedSelection
    | { kind: "template"; tpl: WorkbenchProviderDefinition }
    | { kind: "empty" };
  let previous: SavedSelection | null = null;
  const modelEditorTarget = signal<{ model: EditableModel; previousId?: string } | null>(null);
  const pendingSwitchTarget = signal<SwitchTarget | null>(null);
  let stagedSwitchTarget: SwitchTarget | null = null;
  const confirmResetStorageOpen = signal(false);
  const confirmDeleteMode = signal<"remove" | "removeAndApply" | null>(null);
  let stagedDeleteMode: "remove" | "removeAndApply" | null = null;

  const probeStatus = signal("");
  const probing = signal(false);
  let selectionEpoch = 0;
  let probeEpoch = 0;
  const discovering = signal(false);
  const discoveredResult = signal<{
    models: string[];
    modelParameters?: { [key: string]: NonNullable<EditableModel["parameters"]> };
  } | null>(null);
  const selectedDiscovered = signal<string[]>([]);
  const discoverySearch = signal("");
  let discoveryEpoch = 0;
  const invalidateDiscovery = () => {
    discoveryEpoch++;
    discovering.set(false);
    discoverySearch.set("");
    discoveredResult.set(null);
    selectedDiscovered.set([]);
  };

  const saving = signal(false);
  const draftKeyVisible = signal(false);
  const errorText = signal("");
  const editorError = signal("");
  const savedNotice = signal<string | ReturnType<typeof providerApplyNotice>>("");
  const projectModelsWarning = signal("");

  let disposed = false;
  let uiRevealEpoch = 0;
  let unsubscribeCtrl = controller.subscribe(() => {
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
  };

  const unsubWindowBlur = props.ctx.onWindowBlur?.(() => {
    if (!disposed) clearTransientSecret();
  });

  cleanup(() => {
    disposed = true;
    clearTransientSecret();
    listReader.invalidate();
    unsubscribeCtrl();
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

  const openProviderEditor = (
    item: WorkbenchProviderConfig | WorkbenchProviderDefinition,
    rev: string,
    isNew: boolean,
    keepConfigureOpen = false,
  ) => {
    clearTransientSecret();
    probeStatus.set("");
    editorError.set("");
    invalidateDiscovery();
    modelSearch.set("");
    if (!keepConfigureOpen) {
      configureExpanded.set(false);
      advancedExpanded.set(false);
    }
    try {
      const draft = providerDraft(item);
      editor = new ProviderEditor(
        draft,
        rev,
        "connection" in item && item.connection?.authentication === "none" ? "none" : "apiKey",
      );
      activeSelection.set(
        isNew ? { kind: "new", templateName: item.name } : { kind: "provider", id: item.id },
      );
      bumpEditor();
    } catch (error) {
      errorText.set(errMsg(error));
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
      clearTransientSecret();
      invalidateDiscovery();
      unsubscribeCtrl();
      savedNotice.set("");
      controller = new ModelsController(props.ctx.host, nextTarget);
      unsubscribeCtrl = controller.subscribe(() => {
        if (!disposed) bump();
      });
    }

    const res = await listReader.load(() => controller.list(recheck));
    if (disposed) return;
    if (res.kind === "ready") {
      const st = res.value;
      const curSel = activeSelection();
      if (!curSel && st.data.length > 0 && props.initialView) {
        if (props.initialView === "chatgpt") {
          activeSelection.set({ kind: "chatgpt" });
        } else {
          const preferred =
            st.data.find((p) => p.enabled !== false && p.id !== "chatgpt-siwc") ??
            st.data.find((p) => p.id !== "chatgpt-siwc");
          if (preferred) {
            openProviderEditor(preferred, st.revision, false);
            if (props.initialView === "modelEditor" && preferred.models[0]) {
              modelEditorTarget.set({
                model: { ...preferred.models[0] },
                previousId: preferred.models[0].id,
              });
            }
          }
        }
      } else if (curSel?.kind === "provider") {
        const refreshed = st.data.find((p) => p.id === curSel.id);
        if (refreshed && (!editor || (!editor.dirty && secretInput().length === 0))) {
          openProviderEditor(refreshed, st.revision, false, configureExpanded());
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
    if (!disposed) void load(false);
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
    )
      return;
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

  const saveCurrentProvider = async (keepConfigure = false): Promise<SaveProviderResult> => {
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
    let savedProviderId = draftId;
    const payload: Extract<WorkbenchProviderCommandParams, { operation: "save" | "saveAndApply" }> = {
      operation: "save",
      expectedRevision: editor.expectedRevision,
      provider: editor.draft,
      authentication: auth,
      ...(auth === "apiKey" && rawKey ? { apiKey: rawKey } : {}),
    };
    const target = controller.target;
    const ok = await runProviderCommand(payload, tr("Provider saved."), async (res) => {
      const updated = res as WorkbenchProviderStatus;
      if (target !== controller.target || startController !== controller) return;
      savedProviderId = draftId ?? updated.data.find((p) => p.name === draftName)?.id;
      savedNotice.set(providerApplyNotice(updated, target.projectId));
      const sameDraft =
        editor === savedEditor &&
        startSelectionEpoch === selectionEpoch &&
        secretInput().trim() === rawKey;
      if (sameDraft) {
        clearTransientSecret();
        editor = null;
        if (keepConfigure) configureExpanded.set(true);
        if (!draftId && savedProviderId && activeSelection()?.kind === "new") {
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

  const handleProbe = async (bound?: {
    providerId: string;
    ownerController: ModelsController;
    expectedSelectionEpoch: number;
  }) => {
    if (!editor || editor.dirty || secretInput().length > 0 || probing() || isControllerLocked()) {
      return;
    }
    const owner = editor;
    const ownerController = bound?.ownerController ?? controller;
    const ownerSelectionEpoch = bound?.expectedSelectionEpoch ?? selectionEpoch;
    const sel = activeSelection();
    if (!sel || sel.kind !== "provider") {
      if (!bound) editorError.set(tr("Save the provider first before running a connection probe."));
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
      owner.draft.models.find((m) => m.enabled !== false)?.id ?? owner.draft.models[0]?.id;
    if (!probeModel) {
      editorError.set(tr("Add at least one model to test connection."));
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
    editorError.set("");
    probeStatus.set("");
    errorText.set("");
    try {
      const res = await ownerController.command({
        operation: "probe",
        id: targetProviderId,
        model: probeModel,
      });
      if (isStillCurrent()) {
        const route = res.networkRoute === "proxy" ? tr("via proxy") : tr("direct");
        probeStatus.set(tr("Connected ({0}) · {1}", route, probeModel));
      }
    } catch (error) {
      if (isStillCurrent()) editorError.set(errMsg(error));
    } finally {
      if (!disposed && myProbeEpoch === probeEpoch) probing.set(false);
    }
  };

  const handleSaveAndTest = async () => {
    const saved = await saveCurrentProvider(true);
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
    await handleProbe({
      providerId: saved.providerId,
      ownerController: saved.controller,
      expectedSelectionEpoch: saved.selectionEpoch,
    });
  };

  const handleDiscover = async () => {
    if (!editor || discovering() || providerFieldsDisabled(editor)) return;
    const owner = editor;
    const epoch = ++discoveryEpoch;
    const current = () => !disposed && epoch === discoveryEpoch && owner === editor;
    discovering.set(true);
    editorError.set("");
    discoverySearch.set("");
    errorText.set("");
    discoveredResult.set(null);
    selectedDiscovered.set([]);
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
      if (current() && !providerFieldsDisabled(owner)) {
        discoveredResult.set(res);
        const existing = new Set(owner.draft.models.map((m) => m.id));
        selectedDiscovered.set(res.models.filter((id) => !existing.has(id)));
      }
    } catch (error) {
      if (current()) editorError.set(errMsg(error));
    } finally {
      if (current()) discovering.set(false);
    }
  };

  // 模型变更后：若无未保存的连接表单改动且无默认模型冲突，自动即时保存，消除 Save tax。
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
      void saveCurrentProvider(configureExpanded());
    }
  };

  const subscriptionName = () =>
    currentStatus()?.definitions.find((entry) => entry.id === "chatgpt-siwc")?.name ||
    tr("Subscription");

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
    const st = currentStatus();
    templatePickerOpen.set(false);
    clearTransientSecret();
    errorText.set("");
    savedNotice.set("");
    invalidateDiscovery();
    configureExpanded.set(false);
    advancedExpanded.set(false);
    if (next.kind === "chatgpt" || next.kind === "empty") {
      editor = null;
      activeSelection.set(next.kind === "empty" ? null : next);
      bumpEditor();
      return;
    }
    if (next.kind === "template") {
      const selection = activeSelection();
      if (selection?.kind !== "new") previous = selection;
      if (next.tpl.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
        return;
      }
      if (st) openProviderEditor(next.tpl, st.revision, true);
      return;
    }
    const found = st?.data.find((p) => p.id === next.id);
    if (found && st) {
      if (found.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
      } else {
        openProviderEditor(found, st.revision, false);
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

  const filterModelsForProvider = (models: EditableModel[], provider: WorkbenchProviderConfig) => {
    const localQ = modelSearch().trim().toLowerCase();
    const globalQ = searchQuery().trim().toLowerCase();
    let list = models;
    if (globalQ) {
      const providerMatches = [provider.id, provider.name, provider.baseUrl]
        .join(" ")
        .toLowerCase()
        .includes(globalQ);
      const modelMatches = list.filter((m) =>
        [m.id, m.displayName].join(" ").toLowerCase().includes(globalQ),
      );
      if (modelMatches.length > 0 && !providerMatches) {
        list = modelMatches;
      }
    }
    if (localQ) {
      list = list.filter((m) => [m.id, m.displayName].join(" ").toLowerCase().includes(localQ));
    }
    return list;
  };

  return (
    <View testID="settings.page.models" class="gap-4">
      {/* Top 1-line Header: Unified Search + subtle Refresh + primary Add provider */}
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0">
          <SettingsSearchInput
            testID="settings.models.search"
            size="sm"
            accessibilityLabel={l("Search providers or models…", "搜索供应商或模型…")}
            placeholder={l("Search providers or models…", "搜索供应商或模型…")}
            value={searchQuery()}
            onChange={(e) => searchQuery.set(e.value)}
          />
        </View>
        <Button
          testID="settings.models.refresh"
          variant="ghost"
          size="sm"
          iconOnly
          accessibilityLabel={props.ctx.copy().refresh}
          disabled={listReader.state.kind === "loading" || saving()}
          onPress={() => void load(true)}
        >
          <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="default"
          size="sm"
          testID="settings.models.addProvider"
          disabled={!canFullCrud() || isControllerLocked() || saving() || !currentStatus()}
          onPress={() => {
            hidePreview();
            templatePickerOpen.set(true);
          }}
        >
          <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "inverted")} />
          {l("Add provider", "添加供应商")}
        </Button>
      </View>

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

      {/* Single-Column Cuvii 640pt Workspace: 2 Calm Alma Inset-Grouped Sections */}
      <View testID="settings.models.workbench" class="gap-[22px]">
        {/* Section 1: Subscriptions */}
        <ChatGPTSubscriptionSection
          title={subscriptionName}
          ctx={props.ctx}
          target={resolveTarget}
          canWrite={canFullCrud}
          expanded={() => activeSelection()?.kind === "chatgpt"}
          onToggleExpand={() => {
            if (activeSelection()?.kind === "chatgpt") {
              requestSwitch({ kind: "empty" });
            } else {
              requestSwitch({ kind: "chatgpt" });
            }
          }}
          onChanged={() => {
            props.ctx.onModelsChanged?.();
            void load(false);
          }}
        />

        {/* Section 2: Providers */}
        <SettingsGroup
          testID="settings.models.providersGroup"
          title={l("Providers", "供应商")}
        >
          {() => {
            void tick();
            void editorVersion();
            const scheme = colorScheme();
            const palette = surfacePalette(scheme);
            const st = currentStatus();
            const groups = st ? providerGroups(st, searchQuery()) : null;
            const sel = activeSelection();
            const locked = isControllerLocked();
            const writable = canFullCrud();
            const nativeDesktop = props.ctx.nativeDesktop?.();

            if (listReader.state.kind === "loading" && !st) {
              return (
                <View class="flex-row items-center gap-2 p-3">
                  <Spinner size="sm" />
                  <Text class="text-xs text-muted-foreground">
                    {props.ctx.copy().loading}
                  </Text>
                </View>
              );
            }

            const orderedProviders = groups ? [...groups.enabled, ...groups.disabled] : [];

            const renderConnectionEditor = (ed: ProviderEditor, isNew: boolean, storedKey: boolean) => {
              const conflict = conflictsWithDefault(ed, st);
              const providerDisabled = ed.draft.enabled === false;
              const fieldsDisabled = providerFieldsDisabled(ed);
              const canRevealStored = Boolean(
                nativeDesktop &&
                  !isNew &&
                  sel?.kind === "provider" &&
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

              return (
                <ProviderConnectionEditor
                  editor={ed}
                  isNew={isNew}
                  storedKey={storedKey}
                  fieldsDisabled={fieldsDisabled}
                  providerDisabled={providerDisabled}
                  writable={writable}
                  locked={locked}
                  saving={saving()}
                  probing={probing()}
                  discovering={discovering()}
                  hasConflict={Boolean(conflict)}
                  conflictModelId={conflict?.modelId}
                  canClearDefault={Boolean(
                    writable && !locked && !saving() && st?.revision === ed.expectedRevision,
                  )}
                  fieldVersion={fieldVersion}
                  isDirty={isDirty}
                  secretInput={secretInput}
                  revealedKey={revealedKey}
                  revealingKey={revealingKey}
                  draftKeyVisible={draftKeyVisible}
                  canReveal={canReveal}
                  isKeyShown={isKeyShown}
                  editorError={editorError}
                  probeStatus={probeStatus}
                  locale={props.ctx.locale}
                  onFieldChange={() => fieldVersion.update((v) => v + 1)}
                  onStructureChange={() => bumpEditor()}
                  onSecretChange={(val) => {
                    if (revealedKey() || revealingKey()) hidePreview();
                    if (val.length === 0 && draftKeyVisible()) draftKeyVisible.set(false);
                    ed.credentialsChanged = val.length > 0;
                    secretInput.set(val);
                  }}
                  onSecretBlur={() => {
                    // Disabling a focused input also blurs it. Ignore late events from a replaced editor.
                    if (disposed || ed !== editor) return;
                    if (revealedKey() || revealingKey() || draftKeyVisible()) hidePreview();
                  }}
                  onToggleReveal={() => void handleToggleReveal()}
                  onClearDefault={() => void clearConflictingDefault(ed)}
                  onProbe={() => void handleProbe()}
                  onSaveAndTest={() => void handleSaveAndTest()}
                  onDiscover={() => void handleDiscover()}
                  onDiscard={() => {
                    invalidateDiscovery();
                    ed.discard();
                    editorError.set("");
                    clearTransientSecret();
                    bumpEditor();
                  }}
                  onCancelNew={() => requestSwitch(previous ?? { kind: "empty" })}
                  onSave={() => void saveCurrentProvider(configureExpanded())}
                  onDeleteProvider={() => {
                    hidePreview();
                    stagedDeleteMode = "remove";
                    confirmDeleteMode.set("remove");
                  }}
                  onToggleEnabled={(checked) => {
                    if (!checked) {
                      hidePreview();
                      invalidateDiscovery();
                    }
                    ed.draft.enabled = checked;
                    bumpEditor();
                  }}
                  onAuthChange={(auth) => {
                    ed.authentication = auth;
                    if (auth === "none") clearTransientSecret();
                    bumpEditor();
                  }}
                  advancedOpen={() =>
                    advancedExpanded() || providerDisabled || ed.authentication === "none"
                  }
                  onToggleAdvanced={() => advancedExpanded.set(!advancedExpanded())}
                  onDoneEditing={
                    !isNew && configureExpanded()
                      ? () => {
                          configureExpanded.set(false);
                          advancedExpanded.set(false);
                        }
                      : undefined
                  }
                />
              );
            };

            return (
              <View>
                {/* Inline New Provider Setup Card (auto-expanded connection editor) */}
                {sel?.kind === "new" && editor ? (
                  <View testID="settings.models.detailPane" class="gap-3 py-3">
                    {renderConnectionEditor(editor, true, false)}
                    <View class="gap-1.5">
                      <View class="flex-row items-center justify-between gap-2 pt-1">
                        <Text class="text-xs font-semibold text-muted-foreground">
                          {l(
                            `Models (${editor.draft.models.length})`,
                            `模型（${editor.draft.models.length}）`,
                          )}
                        </Text>
                        <Button
                          variant="outline"
                          size="sm"
                          testID="settings.models.addModel"
                          disabled={providerFieldsDisabled(editor)}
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
                          {l("Add model", "添加模型")}
                        </Button>
                      </View>
                      {editor.draft.models.map((m, idx) => (
                        <ModelRow
                          model={m}
                          divider={idx > 0}
                          disabled={providerFieldsDisabled(editor!)}
                          onToggle={() => {
                            editor?.changeModel(m.id, "toggle");
                            bumpEditor();
                          }}
                          onEdit={() => {
                            hidePreview();
                            modelEditorTarget.set({ model: { ...m }, previousId: m.id });
                          }}
                        />
                      ))}
                    </View>
                  </View>
                ) : null}

                {/* Configured Providers List */}
                {orderedProviders.length === 0 && sel?.kind !== "new" ? (
                  <View class="p-3">
                    <Text class="text-xs text-muted-foreground">
                      {searchQuery()
                        ? props.ctx.copy().models.noMatches
                        : l(
                            "No providers configured. Click Add provider to get started.",
                            "暂未配置供应商，请点击“添加供应商”开始。",
                          )}
                    </Text>
                  </View>
                ) : (
                  orderedProviders.map((p, idx) => {
                    const isExpanded = sel?.kind === "provider" && sel.id === p.id && editor !== null;
                    const ed = isExpanded ? editor! : null;
                    const statusInfo = resolveProviderStatus(p, st, {
                      probing: isExpanded && probing(),
                      saving: isExpanded && saving(),
                      locale: props.ctx.locale,
                    });
                    const storedKey = Boolean(
                      !st?.credentialErrors?.[p.id] &&
                        st?.credentialStates?.[p.id] === "available" &&
                        (st.credentialSources?.[p.id] ?? p.connection?.credentialSource) === "stored",
                    );
                    const needsConnectionSetup =
                      statusInfo.kind === "needs_key" ||
                      statusInfo.kind === "error" ||
                      statusInfo.kind === "off";
                    const showConnectionEditor =
                      isExpanded && (configureExpanded() || needsConnectionSetup);
                    const modelsSource = ed ? ed.draft.models : p.models;
                    const visibleModels = isExpanded
                      ? filterModelsForProvider(modelsSource, p)
                      : modelsSource;
                    const enabledCount = modelsSource.filter((m) => m.enabled !== false).length;
                    const conflict = ed ? conflictsWithDefault(ed, st) : null;
                    const isDirty = () => {
                      void fieldVersion();
                      return ed ? secretInput().length > 0 || ed.dirty : false;
                    };

                    return (
                      <ProviderCard
                        provider={p}
                        statusInfo={statusInfo}
                        storedKey={storedKey}
                        divider={idx > 0 || sel?.kind === "new"}
                        expanded={isExpanded}
                        showConnectionEditor={showConnectionEditor}
                        models={visibleModels}
                        totalModelsCount={modelsSource.length}
                        enabledModelsCount={enabledCount}
                        modelSearch={modelSearch()}
                        fieldsDisabled={ed ? providerFieldsDisabled(ed) : true}
                        probing={isExpanded && probing()}
                        discovering={isExpanded && discovering()}
                        saving={saving()}
                        isDirty={isDirty}
                        hasConflict={Boolean(conflict)}
                        conflictModelId={conflict?.modelId}
                        canClearDefault={Boolean(
                          ed &&
                            writable &&
                            !locked &&
                            !saving() &&
                            st?.revision === ed.expectedRevision,
                        )}
                        writable={writable}
                        locked={locked}
                        editorError={() => (isExpanded ? editorError() : "")}
                        probeStatus={() => (isExpanded ? probeStatus() : "")}
                        locale={props.ctx.locale}
                        connectionEditor={
                          ed && showConnectionEditor
                            ? renderConnectionEditor(ed, false, storedKey)
                            : undefined
                        }
                        onToggleExpand={() => {
                          if (isExpanded) {
                            requestSwitch({ kind: "empty" });
                          } else {
                            requestSwitch({ kind: "provider", id: p.id });
                          }
                        }}
                        onOpenConfigure={() => configureExpanded.set(true)}
                        onDiscover={() => void handleDiscover()}
                        onProbe={() => void handleProbe()}
                        onAddModel={() => {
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
                        onModelSearchChange={(val) => modelSearch.set(val)}
                        onToggleModel={(id) => {
                          if (!ed) return;
                          ed.changeModel(id, "toggle");
                          bumpEditor();
                          maybeAutoSaveModels();
                        }}
                        onEditModel={(m) => {
                          hidePreview();
                          modelEditorTarget.set({ model: { ...m }, previousId: m.id });
                        }}
                        onClearDefault={() => {
                          if (ed) void clearConflictingDefault(ed);
                        }}
                        onDiscard={() => {
                          if (!ed) return;
                          invalidateDiscovery();
                          ed.discard();
                          editorError.set("");
                          clearTransientSecret();
                          bumpEditor();
                        }}
                        onSave={() => void saveCurrentProvider(configureExpanded())}
                      />
                    );
                  })
                )}
              </View>
            );
          }}
        </SettingsGroup>
      </View>

      {/* Focused Add Provider Template Picker Dialog */}
      <ProviderTemplatePickerDialog
        open={templatePickerOpen}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        templates={() => {
          const st = currentStatus();
          return st ? providerGroups(st).templates : [];
        }}
        onPick={(tpl) => requestSwitch({ kind: "template", tpl })}
        onClose={() => templatePickerOpen.set(false)}
      />

      {/* Focused Discovered Models Dialog */}
      <DiscoveredModelsDialog
        result={discoveredResult}
        configuredIds={() => new Set(editor?.draft.models.map((m) => m.id) ?? [])}
        selected={selectedDiscovered}
        search={discoverySearch}
        disabled={() => !editor || providerFieldsDisabled(editor)}
        copy={props.ctx.copy}
        onSearchChange={(val) => discoverySearch.set(val)}
        onSelectedChange={(next) => selectedDiscovered.set(next)}
        onAddSelected={() => {
          const result = discoveredResult();
          if (!result || !editor || providerFieldsDisabled(editor)) return;
          try {
            editor.addDiscovered(result, selectedDiscovered());
            invalidateDiscovery();
            bumpEditor();
            maybeAutoSaveModels();
          } catch (error) {
            errorText.set("");
            editorError.set(errMsg(error));
          }
        }}
        onDismiss={invalidateDiscovery}
      />

      {/* Model Editor Dialog (includes Move up / Move down / Remove model) */}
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
          bumpEditor();
          modelEditorTarget.set(null);
          maybeAutoSaveModels();
        }}
        onMoveDown={(id) => {
          if (!editor) return;
          editor.changeModel(id, "down");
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
