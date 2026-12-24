import {
  FeedbackNotice as InlineFeedback,
  DelayedVisible,
  EmptyState,
  Checkbox,
  Button,
  Input,
  Switch,
  DialogFooter,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@areal/ui-web";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { withDefaultModelCapabilities } from "@areal/provider-config";
import { formatUiMessage, useI18n, UiMessageError } from "../i18n/IntlProvider.js";
import { outcomeUnknown } from "../host-workbench.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { errorCode } from "../errors/errorCopy.js";
import { isHostUuid } from "@areal/client/host-uuid";
import {
  readSubmissionIdentityJson,
  safeRemoveItem,
  writeSubmissionIdentity,
} from "../resilience/safeStorage.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { SettingsSelect } from "./SettingsPageParts.js";
import { Disclosure } from "@areal/ui-web";
import { useTransientValue } from "../lib/useTransientFlag.js";
import { useSettingsOperation } from "./useSettingsOperation.js";
import { useDraftBlocker, useGuardedNavigation } from "./UnsavedChanges.js";
import { ModelEditor } from "./ModelEditor.js";
import { ChatGPTSubscription, subscriptionStatusLabel } from "./ChatGPTSubscription.js";
import { useEffect, useRef, useState } from "react";
import {
  Pencil,
  Trash2,
  Unplug,
  ArrowUp,
  ArrowDown,
  RefreshCw,
  MoreHorizontal,
} from "lucide-react";
import { SettingsSearchInput } from "./SettingsSearchInput.js";
import { EmptySettings, SettingsDialog, useResource } from "./common.js";
import {
  discoveredModels,
  newConnectionDraft,
  subscriptionProjection,
} from "./provider-ui-state.js";
import { ProviderTemplatePicker } from "./ProviderTemplatePicker.js";
import {
  ProviderApiKeySection,
  ProviderBaseUrlSection,
} from "./model-provider-section/ProviderCardSections.js";
import { ProviderApiFormatSelect } from "./model-provider-section/ProviderApiFormatSelect.js";
import { useApiKeyReveal } from "./useApiKeyReveal.js";
import { useProviderDiscovery, type DiscoveryConnection } from "./useProviderDiscovery.js";
import "./ModelSettings.layout.css";
import "@areal/harness-ui/model-catalog.css";
import type { Action, CommandParams, Data } from "../services.js";

const CHATGPT = "chatgpt";
const RESET_STORAGE_KEY = "areal-gui:pending-reset-storage";
const RESET_CONNECTION_ERRORS = new Set([
  "CAPABILITY_UNAVAILABLE",
  "RECONNECTING",
  "DISCONNECTED",
  "TIMEOUT",
  "CORE_UNAVAILABLE",
  "methodNotFound",
]);
type ResetIdentity = { commandId: string; expectedRevision: string };
function readPendingReset() {
  return readSubmissionIdentityJson(
    RESET_STORAGE_KEY,
    (value): value is ResetIdentity =>
      typeof value === "object" &&
      value !== null &&
      "commandId" in value &&
      isHostUuid(value.commandId) &&
      "expectedRevision" in value &&
      typeof value.expectedRevision === "string",
  );
}
function validBaseUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

export function ModelSettings({
  action,
  subscription,
  providerRevision,
  connectionState = "ready",
}: {
  action: Action;
  subscription?: Data;
  providerRevision?: string;
  connectionState?: string;
}) {
  const { t } = useI18n();
  const navigate = useGuardedNavigation();
  const api = <P extends CommandParams<"providers">>(request: P) => action("providers", request);
  const state = useResource(
    () => api({ operation: "list" }),
    `application:${connectionState}:${providerRevision ?? ""}`,
    currentErrorText,
  );
  const [loadedSubscription, setLoadedSubscription] = useState<Data>();
  const account = subscription ?? loadedSubscription;
  const accountModels: Data[] = account?.models ?? [];
  const accountStatus = account;
  const accountEnabled = account?.authenticated === true;
  const accountProjection = subscriptionProjection(account);
  const accountReady = accountProjection.canTest;
  const accountLabel = accountStatus
    ? t("settings.chatGPTSubscription.valueSubscriptionValue", {
        value0: accountStatus.email || "ChatGPT",
        value1: subscriptionStatusLabel(t, accountStatus.state),
      })
    : "";
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [picker, setPicker] = useState(false);
  const [draft, setDraft] = useState<Data | null>(null);
  const [key, setKey] = useState<string | undefined>();
  const [keyVisible, setKeyVisible] = useState(false);
  const { busy, error, errorDetail, message, setError, setMessage, run, execute } =
    useSettingsOperation();
  const [remove, setRemove] = useState<Data | null>(null);
  const [resetStorageOpen, setResetStorageOpen] = useState(false);
  const [pendingReset, setPendingReset] = useState(readPendingReset);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === RESET_STORAGE_KEY || event.key === null)
        setPendingReset(readPendingReset());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const resetStorage = (original?: ResetIdentity) =>
    run(async () => {
      const current = readPendingReset();
      if (
        current.status === "corrupt" ||
        (current.status === "ok" ? current.value.commandId : undefined) !== original?.commandId
      ) {
        setPendingReset(current);
        setResetStorageOpen(false);
        return;
      }
      const identity = original ?? {
        commandId: crypto.randomUUID(),
        expectedRevision: state.value?.revision,
      };
      if (!original && !writeSubmissionIdentity(RESET_STORAGE_KEY, JSON.stringify(identity)).ok)
        throw new UiMessageError({ id: "settings.modelSettings.resetRecordUnavailable" });
      setPendingReset({ status: "ok", value: identity });
      const settle = () => {
        const stored = readPendingReset();
        if (stored.status === "ok" && stored.value.commandId === identity.commandId)
          safeRemoveItem(RESET_STORAGE_KEY);
        setPendingReset(readPendingReset());
      };
      try {
        const result = await api({ operation: "resetStorage", ...identity });
        // 仅归档已确认时先清除旧目录，随后独立刷新凭据状态。
        state.accept("storageReset" in result ? undefined : result);
      } catch (cause) {
        // 续跑未送达时，原命令的结果仍然未知。
        const resumeUnavailable = original && RESET_CONNECTION_ERRORS.has(errorCode(cause) ?? "");
        if (!outcomeUnknown(cause) && !resumeUnavailable) {
          settle();
          throw cause;
        }
        setResetStorageOpen(false);
        await state.refresh();
        return;
      }
      settle();
      setResetStorageOpen(false);
      await state.refresh();
      setMessage({ id: "settings.modelSettings.credentialStorageReset" });
    });
  const [modelDraft, setModelDraft] = useState<{ model: Data; index: number } | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [probe, setProbe] = useState<Data>({});
  const items: Data[] = state.value?.data ?? [];
  const provider = draft ?? items.find((p) => p.id === selected);
  const authentication = provider?.authentication ?? (provider?.apiKeyEnv ? "apiKey" : "none");
  const reveal = useApiKeyReveal(
    action,
    !picker && authentication === "apiKey" ? provider?.id : undefined,
    state.value?.revision,
  );
  let discoveryConnection: DiscoveryConnection | null = null;
  if (provider && ["chatCompletions", "responses"].includes(provider.protocol)) {
    if (validBaseUrl(provider.baseUrl)) {
      const credential: DiscoveryConnection["credential"] | null =
        authentication === "none"
          ? { kind: "none" }
          : key?.trim()
            ? { kind: "draft", value: key }
            : provider.id && state.value?.credentialStates?.[provider.id] === "available"
              ? {
                  kind: "saved",
                  providerId: provider.id,
                  expectedRevision: draft?.basedOnRevision ?? state.value.revision,
                }
              : null;
      if (credential)
        discoveryConnection = {
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          credential,
        };
    }
  }
  const discovery = useProviderDiscovery(action, discoveryConnection);
  const visibleModels = (provider?.models ?? [])
    .map((model: Data, index: number) => ({ model, index }))
    .filter(({ model }: { model: Data }) =>
      `${model.displayName ?? ""} ${model.id}`.toLowerCase().includes(modelQuery.toLowerCase()),
    );
  const recentSave = useTransientValue<{ revision: string; providerId: string }>(3000);
  const edit = (patch: Data) => {
    recentSave.clear();
    setDraft({
      ...provider,
      ...patch,
      basedOnRevision: draft?.basedOnRevision ?? state.value?.revision,
    });
    setError("");
    setMessage("");
  };
  const editConnection = (patch: Data) => {
    discovery.invalidate();
    setChecked([]);
    edit(patch);
  };
  const select = (item: Data) => {
    recentSave.clear();
    reveal.reset();
    discovery.invalidate();
    setChecked([]);
    setSelected(item.id);
    setPicker(false);
    setDraft(null);
    setKey(undefined);
    setKeyVisible(false);
    setModelQuery("");
    setError("");
    setMessage("");
  };
  const choose = (id: string) => navigate(() => select({ id }));
  const save = async (candidate = provider, apiKey = key) => {
    if (!candidate) throw new UiMessageError({ id: "settings.modelSettings.noProviderToSave" });
    if (!validBaseUrl(candidate.baseUrl))
      throw new UiMessageError({ id: "settings.modelProvider.invalidBaseUrl" });
    let result: Data;
    try {
      result = await api({
        operation: "save",
        expectedRevision: candidate.basedOnRevision ?? state.value?.revision,
        provider: {
          id: candidate.id,
          name: candidate.name,
          baseUrl: candidate.baseUrl,
          protocol: candidate.protocol,
          enabled: candidate.enabled,
          models: candidate.models,
          parameters: candidate.parameters,
        },
        authentication: candidate.authentication ?? (candidate.apiKeyEnv ? "apiKey" : "none"),
        ...(apiKey !== undefined ? { apiKey } : {}),
      });
    } catch (cause) {
      await state.refresh();
      throw cause;
    }
    const saved = candidate.id
      ? result.data.find((p: Data) => p.id === candidate.id)
      : result.data.at(-1);
    state.accept(result);
    select(saved);
    if (result.application?.kind === "applied" || result.application?.kind === "saved")
      recentSave.trigger({ revision: result.revision, providerId: saved.id });
    setProbe({});
    return saved;
  };
  const baseline = items.find((item) => item.id === selected);
  const apiKeyConfigured =
    !!provider?.id && state.value?.credentialStates?.[provider.id] === "available";
  const canProbe =
    provider?.enabled &&
    (authentication === "none" || (key === undefined ? apiKeyConfigured : !!key.trim()));
  // 开关与输入框是草稿；状态只投影 Core 的已保存目录和凭据诊断。
  const credentialErrors = (
    state.value as typeof state.value & { credentialErrors?: Record<string, string> }
  )?.credentialErrors;
  const credentialError = (id: string) =>
    state.value?.credentialStates?.[id] === "unavailable" ? credentialErrors?.[id] : undefined;
  const providerCredentialError = provider?.id ? credentialError(provider.id) : undefined;
  const savedStatus = (item?: Data) =>
    !item
      ? t("settings.modelSettings.unsaved")
      : !item.enabled
        ? t("settings.modelSettings.disabled")
        : state.value?.credentialStates?.[item.id] === "checking" ||
            (item.apiKeyEnv && !state.value?.credentialStates?.[item.id])
          ? t("settings.modelSettings.checkingCredentials")
          : credentialError(item.id) === "migrationPending"
            ? t("settings.modelSettings.credentialMigrating")
            : credentialError(item.id) === "storageAuthorizationRequired"
              ? t("settings.modelSettings.keychainAuthorizationRequired")
              : credentialError(item.id) === "credentialHostRestartRequired"
                ? t("settings.modelSettings.credentialHostRestartRequired")
                : credentialError(item.id) === "storageTimeout"
                  ? t("settings.modelSettings.storageTimeout")
                  : credentialError(item.id) === "envelopeCorrupted"
                    ? t("settings.modelSettings.envelopeCorrupted")
                    : credentialError(item.id) === "checkUnavailable"
                      ? t("settings.modelSettings.credentialCheckUnavailable")
                      : credentialError(item.id) === "storageLocked"
                        ? t("settings.modelSettings.keychainLocked")
                        : credentialError(item.id) === "storageMissing"
                          ? t("settings.modelSettings.storedCredentialMissing")
                          : state.value?.credentialStates?.[item.id] === "unavailable"
                            ? t("settings.modelSettings.missingCredentials")
                            : t("settings.modelSettings.available");
  const dirty =
    key !== undefined ||
    (draft !== null &&
      (!baseline ||
        Object.keys(draft).some(
          (field) =>
            field !== "basedOnRevision" &&
            JSON.stringify(draft[field]) !==
              JSON.stringify(
                field === "authentication"
                  ? baseline.apiKeyEnv
                    ? "apiKey"
                    : "none"
                  : baseline[field],
              ),
        )));
  const discard = () => {
    reveal.reset();
    discovery.invalidate();
    setChecked([]);
    setDraft(null);
    setKey(undefined);
    setKeyVisible(false);
    setError("");
  };
  useDraftBlocker({
    label: { id: "settings.modelSettings.provider" },
    dirty,
    busy,
    discard,
    save: () =>
      execute(async () => {
        await save();
      }),
  });
  const saveThen = (task: (saved: Data) => Promise<void>) =>
    run(async () => {
      const saved = draft || key !== undefined ? await save() : provider;
      await task(saved);
    });
  const testModel = (model: string) =>
    saveThen(async (saved) => {
      const result = await api({ operation: "probe", id: saved.id, model });
      await state.refresh();
      setProbe((previous) => ({ ...previous, [model]: true }));
      setMessage({
        id:
          result.networkRoute === "proxy"
            ? "settings.modelSettings.connectedViaProxy"
            : result.networkRoute === "direct"
              ? "settings.modelSettings.connectedDirectly"
              : "settings.modelSettings.connectedToModelValue",
        values: { value0: model },
      });
    });
  const current =
    selected ??
    (accountEnabled ? CHATGPT : (items.find((item) => item.enabled)?.id ?? items[0]?.id ?? null));
  useEffect(() => {
    // 初始选择只决定一次；账号临时状态变化不能把用户移到另一份连接配置。
    if (selected === null && !picker && state.value)
      setSelected(
        accountEnabled
          ? CHATGPT
          : (items.find((item) => item.enabled)?.id ?? items[0]?.id ?? CHATGPT),
      );
  }, [selected, picker, state.value, accountEnabled]);
  const application = state.value?.application;
  const showSaveResult =
    !dirty &&
    !picker &&
    recentSave.value !== null &&
    recentSave.value.providerId === current &&
    recentSave.value.revision === state.value?.revision;
  const applicationMessage = !state.value
    ? ""
    : application?.kind === "unknown"
      ? t("settings.modelSettings.savedUnconfirmed")
      : application?.kind === "failed"
        ? t("settings.modelSettings.savedFailed")
        : application?.kind === "deferred"
          ? t(
              application.reason === "disconnected"
                ? "settings.modelSettings.savedDisconnected"
                : "settings.modelSettings.savedDeferred",
            )
          : application?.kind === "applied" && showSaveResult
            ? t("settings.modelSettings.savedAndApplied")
            : application?.kind === "saved" && showSaveResult
              ? t("settings.modelSettings.saved")
              : "";
  const showSaveFooter = !picker && current !== CHATGPT && !!provider;
  const canShortcutSave =
    showSaveFooter && dirty && !busy && !modelDraft && !remove && !resetStorageOpen;
  const triggerSaveRef = useRef<() => void>(() => {});
  triggerSaveRef.current = () => {
    void run(async () => {
      await save();
    });
  };
  useEffect(() => {
    if (!canShortcutSave) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        triggerSaveRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [canShortcutSave]);
  const retryApplyButton =
    application?.kind === "failed" ? (
      <Button
        type="button"
        variant="link"
        size="sm"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            try {
              state.accept(
                await api({
                  operation: "apply",
                  expectedRevision: state.value?.revision,
                }),
              );
            } finally {
              await state.refresh();
            }
          })
        }
      >
        {t("settings.modelSettings.retryApply")}
      </Button>
    ) : null;
  const configurationStatusContent = busy
    ? t("settings.modelSettings.saving")
    : state.loading && !state.value
      ? t("settings.modelSettings.loading")
      : applicationMessage;
  const refreshCatalog = () =>
    navigate(() => {
      discard();
      void state.refresh();
    });
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const catalog = [
    { id: CHATGPT, name: "ChatGPT", enabled: accountEnabled },
    ...items.map((item) => ({
      id: item.id as string,
      name: item.name as string,
      enabled: !!item.enabled,
    })),
  ].filter((item) => matches(item.name));
  const enabled = catalog.filter((item) => item.enabled);
  const disabled = catalog.filter((item) => !item.enabled);
  const overrides = Object.entries(state.value?.effective?.sources ?? {}).filter(
    ([field, source]) =>
      field.startsWith("model.") && ["env", "cli"].includes((source as Data).kind),
  );
  const subscriptionModels = accountModels.filter((model) =>
    `${model.displayName ?? model.name ?? ""} ${model.id}`
      .toLowerCase()
      .includes(modelQuery.toLowerCase()),
  );
  const modelSearch = (
    <SettingsSearchInput
      placeholder={t("settings.modelSettings.searchModelNameOrID")}
      aria-label={t("settings.modelSettings.searchModelNameOrID")}
      value={modelQuery}
      onChange={(e) => setModelQuery(e.target.value)}
      onClear={() => setModelQuery("")}
      clearLabel={t("settings.modelSettings.clearModelSearch")}
      containerClassName="provider-model-search"
    />
  );
  const feedbackError =
    error || reveal.error || (application?.kind === "failed" ? application.message : "");
  const feedbackDetail = error ? errorDetail : undefined;
  return (
    <div className="model-settings">
      {pendingReset.status === "corrupt" && (
        <FeedbackNotice tone="error" message={t("settings.modelSettings.resetRecordUnavailable")} />
      )}
      {pendingReset.status === "ok" && !resetStorageOpen && (
        <FeedbackNotice
          tone="warning"
          message={t("settings.modelSettings.pendingResetStorage")}
          actions={
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void resetStorage(pendingReset.value)}
            >
              {t("settings.modelSettings.resumeResetStorage")}
            </Button>
          }
        />
      )}
      {state.error ? (
        <FeedbackNotice
          tone="error"
          message={state.error}
          actions={
            <Button variant="outline" size="sm" disabled={busy} onClick={refreshCatalog}>
              {t("errors.action.retry")}
            </Button>
          }
        />
      ) : feedbackError && feedbackDetail ? (
        <FeedbackNotice
          tone="error"
          message={formatUiMessage(t, feedbackError)}
          detail={feedbackDetail}
        />
      ) : (
        <InlineFeedback layout="stacked" {...feedbackProps(t, feedbackError, message)} />
      )}
      <div
        className="provider-settings"
        data-provider={current === CHATGPT && !picker ? CHATGPT : "custom"}
      >
        <aside
          className="provider-navigation"
          aria-label={t("settings.modelSettings.providerCatalog")}
        >
          <div className="provider-navigation-top">
            <h2>{t("settings.modelSettings.provider")}</h2>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("settings.modelSettings.refreshProviders")}
              disabled={busy || state.loading}
              onClick={refreshCatalog}
            >
              <RefreshCw size={16} />
            </Button>
          </div>
          <SettingsSearchInput
            placeholder={t("settings.modelSettings.searchProviders")}
            aria-label={t("settings.modelSettings.searchProviders")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onClear={() => setQuery("")}
            clearLabel={t("settings.modelSettings.clearSearch")}
          />

          <div className="provider-catalog">
            {[
              ["enabled", t("settings.modelSettings.enabled"), enabled],
              ["disabled", t("settings.modelSettings.notEnabled"), disabled],
            ].map(([id, label, group]) =>
              (group as typeof catalog).length ? (
                <section key={id as string}>
                  <p className="provider-catalog-label">{label as string}</p>
                  {(group as typeof catalog).map((item) => (
                    <Button
                      type="button"
                      variant="row"
                      size="auto"
                      active={current === item.id}
                      className="min-h-10 w-full"
                      key={item.id}
                      aria-current={current === item.id}
                      data-enabled={item.enabled}
                      disabled={busy}
                      onClick={() => choose(item.id)}
                    >
                      <span className="provider-catalog-dot" aria-hidden="true" />
                      <span className="min-w-0 flex-1 break-words">{item.name}</span>
                    </Button>
                  ))}
                </section>
              ) : null,
            )}
            {!catalog.length && (
              <div className="provider-list-empty">
                <p className="settings-muted">
                  {state.loading
                    ? t("settings.modelSettings.loadingProviders")
                    : query
                      ? t("settings.modelSettings.noMatchingProviders")
                      : t("settings.modelSettings.noProvidersAdded")}
                </p>
                {!state.loading && query && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setQuery("")}>
                    {t("settings.pluginCenter.clearSearch")}
                  </Button>
                )}
              </div>
            )}
          </div>
          <Button
            className="mt-2 shrink-0 self-stretch"
            variant="outline"
            disabled={busy}
            onClick={() =>
              navigate(() => {
                discard();
                setPicker(true);
                setSelected(null);
                setMessage("");
              })
            }
          >
            {t("settings.modelSettings.addProvider")}
          </Button>
        </aside>
        <div className="provider-detail">
          <div className="provider-detail-scroll">
            {!showSaveFooter && (
              <div
                className="provider-file-status"
                role="status"
                aria-label={t("settings.modelSettings.configurationStatus")}
              >
                {configurationStatusContent}
                {retryApplyButton}
              </div>
            )}
            {overrides.length > 0 && (
              <p className="settings-muted" role="status">
                {t("settings.modelSettings.commandLineOrEnvironmentSettingsOverrideFile")}
                {overrides
                  .map(
                    ([field, source]) =>
                      `${field}：${(source as Data).name ?? (source as Data).flag}`,
                  )
                  .join(" ")}
              </p>
            )}
            {picker && (
              <ProviderTemplatePicker
                disabled={busy}
                onBack={() => choose(current ?? CHATGPT)}
                onCreate={(definition) => {
                  if (definition.subscription) {
                    choose(CHATGPT);
                    return;
                  }
                  const authentication = definition.authMethods?.includes("apiKey")
                    ? "apiKey"
                    : "none";
                  discovery.invalidate();
                  setChecked([]);
                  setSelected("");
                  setDraft(newConnectionDraft(definition, authentication, state.value?.revision));
                  setKey(authentication === "apiKey" ? "" : undefined);
                  setKeyVisible(false);
                  setPicker(false);
                  setError("");
                  setMessage("");
                }}
              />
            )}
            <div hidden={picker || (current !== CHATGPT && !provider)}>
              <header className="provider-detail-heading">
                <div>
                  <h2>
                    {current === CHATGPT
                      ? "ChatGPT"
                      : provider?.name || t("settings.modelSettings.newProvider")}
                  </h2>
                  <p
                    className="settings-muted"
                    role="status"
                    aria-label={t("settings.modelSettings.providerStatus")}
                  >
                    {current === CHATGPT
                      ? accountLabel || t("settings.modelSettings.loadingSubscriptionStatus")
                      : savedStatus(baseline)}
                  </p>
                </div>
                {current !== CHATGPT && provider && (
                  <div className="provider-heading-actions">
                    <label className="provider-enable-control">
                      {t("settings.modelSettings.enable")}
                      <Switch
                        disabled={busy}
                        aria-label={t("settings.modelSettings.enableProvider")}
                        checked={provider.enabled}
                        onCheckedChange={(enabled) => edit({ enabled })}
                      />
                    </label>
                    {provider.id && (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={t("settings.modelSettings.moreProviderActions")}
                              disabled={busy}
                            />
                          }
                        >
                          <MoreHorizontal size={16} />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            aria-label={t("settings.modelSettings.removeValue", {
                              value0: provider.name,
                            })}
                            disabled={busy}
                            onClick={() => navigate(() => setRemove(provider))}
                          >
                            <Trash2 size={14} />
                            {t("settings.modelSettings.removeProvider")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                )}
              </header>
              <div hidden={current !== CHATGPT} className="chatgpt-subscription-panel">
                <ChatGPTSubscription
                  action={action}
                  status={subscription}
                  connectionState={connectionState}
                  onStatusChange={setLoadedSubscription}
                />
              </div>
              {current === CHATGPT ? (
                <div className="provider-model-section">
                  <div className="provider-connection-summary">
                    <span>{accountLabel || t("settings.modelSettings.chatgptSubscription")}</span>
                  </div>
                  <h3>
                    {t("settings.modelSettings.modelCount", {
                      count: accountModels.length,
                    })}
                  </h3>
                  {modelSearch}
                  <div
                    className="subscription-model-list provider-model-scroll"
                    aria-label={t("settings.modelSettings.chatgptModels")}
                  >
                    {subscriptionModels.map((model) => (
                      <div key={model.id} className="provider-model-row">
                        <div className="provider-model-label">
                          <strong>{model.displayName || model.name || model.id}</strong>
                        </div>
                      </div>
                    ))}
                    {!subscriptionModels.length && (
                      <p className="settings-muted provider-list-empty">
                        {modelQuery
                          ? t("settings.modelSettings.noMatchingModels")
                          : accountReady
                            ? t("settings.modelSettings.noModelsAvailableForThisAccount")
                            : accountProjection.state === "signed_out" && !account?.login
                              ? t("settings.modelSettings.signInOrRefreshYourAccountIn")
                              : t("settings.modelSettings.refreshSubscription")}
                      </p>
                    )}
                  </div>
                </div>
              ) : provider ? (
                <fieldset disabled={busy} className="provider-inline provider-connection-form">
                  <div>
                    <label className="mb-1 block text-ui-base text-foreground-subtle">
                      {t("settings.modelProvider.apiFormat")}
                    </label>
                    <ProviderApiFormatSelect
                      value={provider.protocol}
                      onChange={(protocol) => editConnection({ protocol })}
                    />
                  </div>
                  <div className="provider-name-field">
                    <label className="settings-muted" htmlFor="provider-name">
                      {t("settings.modelSettings.providerName")}
                    </label>
                    <div className="provider-name-control">
                      <Input
                        id="provider-name"
                        aria-label={t("settings.modelSettings.providerName")}
                        size="lg"
                        value={provider.name}
                        onChange={(event) => edit({ name: event.target.value })}
                        emphasis="strong"
                        className="flex-1"
                      />
                    </div>
                  </div>
                  <ProviderBaseUrlSection
                    baseUrlValue={provider.baseUrl}
                    onBaseUrlChange={(baseUrl) => editConnection({ baseUrl })}
                    onBaseUrlBlur={() => {}}
                  />
                  <div>
                    <span className="mb-1 block text-ui-base text-foreground-subtle">
                      {t("settings.modelSettings.authentication")}
                    </span>
                    <SettingsSelect
                      aria-label={t("settings.modelSettings.authentication")}
                      value={authentication}
                      onValueChange={(value) => {
                        reveal.reset();
                        setKeyVisible(false);
                        editConnection({
                          authentication: value as "apiKey" | "none",
                        });
                        if (value === "none") setKey(undefined);
                      }}
                    >
                      <option value="apiKey">API Key</option>
                      <option value="none">{t("settings.modelSettings.noAuthentication")}</option>
                    </SettingsSelect>
                  </div>
                  {authentication === "apiKey" && (
                    <div>
                      {provider.id && providerCredentialError && !key && (
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <p role="status">
                            {providerCredentialError === "migrationPending"
                              ? t("settings.modelSettings.credentialMigrating")
                              : providerCredentialError === "storageLocked"
                                ? t("settings.modelSettings.keychainLocked")
                                : providerCredentialError === "storageAuthorizationRequired"
                                  ? t("settings.modelSettings.keychainAuthorizationRequired")
                                  : providerCredentialError === "credentialHostRestartRequired"
                                    ? t("settings.modelSettings.credentialHostRestartRequired")
                                    : providerCredentialError === "storageTimeout"
                                      ? t("settings.modelSettings.storageTimeout")
                                      : providerCredentialError === "envelopeCorrupted"
                                        ? t("settings.modelSettings.envelopeCorrupted")
                                        : providerCredentialError === "checkUnavailable"
                                          ? t("settings.modelSettings.credentialCheckUnavailable")
                                          : providerCredentialError === "storageMissing"
                                            ? t("settings.modelSettings.storedCredentialMissing")
                                            : t("settings.modelSettings.missingCredentials")}
                          </p>
                          {(providerCredentialError === "storageAuthorizationRequired" ||
                            providerCredentialError === "storageLocked") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  const result = await api({ operation: "authorizeStorage" });
                                  state.accept(result);
                                  await state.refresh();
                                  setMessage({ id: "settings.modelSettings.keychainAuthorized" });
                                })
                              }
                            >
                              {providerCredentialError === "storageAuthorizationRequired"
                                ? t("settings.modelSettings.authorizeKeychain")
                                : t("settings.modelSettings.unlockKeychain")}
                            </Button>
                          )}
                          {(providerCredentialError === "storageMissing" ||
                            providerCredentialError === "envelopeCorrupted") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy || pendingReset.status !== "missing"}
                              onClick={() => setResetStorageOpen(true)}
                            >
                              {t("settings.modelSettings.resetCredentialStorage")}
                            </Button>
                          )}
                          {(providerCredentialError === "storageTimeout" ||
                            providerCredentialError === "checkUnavailable" ||
                            providerCredentialError === "credentialHostRestartRequired") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() =>
                                void state.refreshWith(() =>
                                  api({ operation: "list", recheck: true }),
                                )
                              }
                            >
                              {t("settings.modelSettings.retryCredentialCheck")}
                            </Button>
                          )}
                        </div>
                      )}
                      <ProviderApiKeySection
                        apiKeyConfigured={apiKeyConfigured}
                        apiKeyLoading={reveal.loading}
                        apiKeyValue={key || reveal.value}
                        apiKeyVisible={key ? keyVisible : !!reveal.value}
                        onApiKeyChange={(value) => {
                          reveal.reset();
                          setKey(value);
                          editConnection({});
                        }}
                        onToggleApiKeyVisibility={() => {
                          if (key) setKeyVisible(!keyVisible);
                          else {
                            setKeyVisible(false);
                            void reveal.toggle();
                          }
                        }}
                        onApiKeyBlur={() => {}}
                      />
                    </div>
                  )}
                  <div className="provider-model-section">
                    <div className="provider-connection-summary">
                      <span>{savedStatus(baseline)}</span>
                      <Button
                        variant="outline"
                        disabled={
                          busy || !canProbe || !provider.models.some((m: Data) => m.enabled)
                        }
                        onClick={() =>
                          void testModel(provider.models.find((model: Data) => model.enabled).id)
                        }
                      >
                        {t("settings.modelSettings.testConnection")}
                      </Button>
                    </div>
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
                      <span className="text-ui-base text-foreground-subtle">
                        {t("settings.modelSettings.modelCount", {
                          count: provider.models.length,
                        })}
                      </span>
                      <div className="flex gap-2">
                        <Button
                          variant="secondary"
                          disabled={!discoveryConnection || discovery.state.kind === "loading"}
                          onClick={() => {
                            setError("");
                            setChecked([]);
                            discovery.refresh();
                          }}
                        >
                          {t("settings.modelSettings.fetchModels")}
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() =>
                            setModelDraft({
                              model: withDefaultModelCapabilities(
                                {
                                  id: "",
                                  enabled: true,
                                  parameters: {},
                                },
                                provider.parameters,
                              ),
                              index: -1,
                            })
                          }
                        >
                          {t("settings.modelSettings.addModel")}
                        </Button>
                      </div>
                    </div>
                    <DelayedVisible active={discovery.state.kind === "loading"}>
                      <p className="settings-muted" role="status">
                        {t("settings.modelSettings.fetchingModels")}
                      </p>
                    </DelayedVisible>
                    {discovery.state.kind === "failed" && (
                      <FeedbackNotice
                        tone="error"
                        message={discovery.state.message}
                        detail={discovery.state.detail}
                      />
                    )}
                    {discovery.state.kind === "ready" && (
                      <div
                        className="provider-discovered-models"
                        aria-label={t("settings.modelSettings.selectModels")}
                      >
                        <p className="settings-muted">
                          {t(
                            discovery.state.models.length
                              ? "settings.modelSettings.chooseModelsToAddFromTheService"
                              : "settings.modelSettings.emptyDiscovery",
                          )}
                        </p>
                        {discovery.state.models.map((id) => (
                          <label key={id}>
                            <Checkbox
                              disabled={provider.models.some((model: Data) => model.id === id)}
                              checked={
                                checked.includes(id) ||
                                provider.models.some((model: Data) => model.id === id)
                              }
                              onCheckedChange={(nextChecked) =>
                                setChecked(
                                  nextChecked
                                    ? [...checked, id]
                                    : checked.filter((value) => value !== id),
                                )
                              }
                            />
                            {id}
                          </label>
                        ))}
                        {discovery.state.models.length > 0 && (
                          <Button
                            variant="secondary"
                            disabled={!checked.length}
                            onClick={() => {
                              const result = discovery.state;
                              if (result.kind !== "ready") return;
                              edit({
                                models: [
                                  ...provider.models,
                                  ...discoveredModels(provider, checked, result.modelParameters),
                                ],
                              });
                              setChecked([]);
                            }}
                          >
                            {t("settings.modelSettings.addSelectedModels")}
                          </Button>
                        )}
                      </div>
                    )}
                    {modelSearch}
                    {provider.models.length ? (
                      <div className="provider-model-scroll overflow-hidden rounded-lg border border-input-border bg-input">
                        {visibleModels.map(({ model, index }: { model: Data; index: number }) => (
                          <div
                            key={`${model.id}:${index}`}
                            className="provider-model-row flex items-center gap-2 px-3 py-2 border-b border-input-border last:border-b-0"
                          >
                            <div className="min-w-0 flex-1 provider-model-label">
                              <strong>{model.displayName || model.id}</strong>
                              {model.displayName && model.displayName !== model.id && (
                                <small>{model.id}</small>
                              )}
                            </div>
                            {probe[model.id] && (
                              <small>{t("settings.modelSettings.connected")}</small>
                            )}
                            <Switch
                              disabled={busy}
                              size="sm"
                              aria-label={t("settings.modelSettings.enableModelValue", {
                                value0: model.id,
                              })}
                              checked={model.enabled}
                              onCheckedChange={(enabled) =>
                                edit({
                                  models: provider.models.map((m: Data, i: number) =>
                                    i === index ? { ...m, enabled } : m,
                                  ),
                                })
                              }
                            />
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label={t(
                                      "settings.modelSettings.moreActionsForModelValue",
                                      {
                                        value0: model.displayName || model.id,
                                      },
                                    )}
                                    disabled={busy}
                                  />
                                }
                              >
                                <MoreHorizontal size={16} />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  aria-label={t("settings.modelSettings.testModelValue", {
                                    value0: model.id,
                                  })}
                                  disabled={busy || !canProbe || !model.enabled}
                                  onClick={() => void testModel(model.id)}
                                >
                                  <Unplug size={14} />
                                  {t("settings.modelSettings.testConnection")}
                                </DropdownMenuItem>

                                <DropdownMenuItem
                                  aria-label={t("settings.modelSettings.editModelValue", {
                                    value0: model.id,
                                  })}
                                  disabled={busy}
                                  onClick={() =>
                                    setModelDraft({
                                      model,
                                      index,
                                    })
                                  }
                                >
                                  <Pencil size={14} />
                                  {t("settings.modelSettings.editModel")}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  aria-label={t("settings.modelSettings.moveModelValueUp", {
                                    value0: model.id,
                                  })}
                                  disabled={busy || index === 0}
                                  onClick={() => {
                                    const models = [...provider.models];
                                    [models[index - 1], models[index]] = [
                                      models[index],
                                      models[index - 1],
                                    ];
                                    edit({ models });
                                  }}
                                >
                                  <ArrowUp size={14} />
                                  {t("settings.modelSettings.moveUp")}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  aria-label={t("settings.modelSettings.moveModelValueDown", {
                                    value0: model.id,
                                  })}
                                  disabled={busy || index === provider.models.length - 1}
                                  onClick={() => {
                                    const models = [...provider.models];
                                    [models[index + 1], models[index]] = [
                                      models[index],
                                      models[index + 1],
                                    ];
                                    edit({ models });
                                  }}
                                >
                                  <ArrowDown size={14} />
                                  {t("settings.modelSettings.moveDown")}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  aria-label={t("settings.modelSettings.deleteModelValue", {
                                    value0: model.id,
                                  })}
                                  disabled={busy}
                                  onClick={() =>
                                    edit({
                                      models: provider.models.filter(
                                        (_: Data, i: number) => i !== index,
                                      ),
                                    })
                                  }
                                >
                                  <Trash2 size={14} />
                                  {t("settings.modelSettings.deleteModel")}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        ))}
                        {!visibleModels.length && (
                          <EmptyState
                            size="compact"
                            title={t("settings.modelSettings.noMatchingModels")}
                            action={
                              modelQuery ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setModelQuery("")}
                                >
                                  {t("settings.pluginCenter.clearSearch")}
                                </Button>
                              ) : undefined
                            }
                          />
                        )}
                      </div>
                    ) : (
                      <EmptyState
                        size="compact"
                        title={t("settings.modelSettings.noModelsYetAddAModelOr")}
                        action={
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setModelDraft({
                                model: withDefaultModelCapabilities(
                                  {
                                    id: "",
                                    enabled: true,
                                    parameters: {},
                                  },
                                  provider.parameters,
                                ),
                                index: -1,
                              })
                            }
                          >
                            {t("settings.modelSettings.addModel")}
                          </Button>
                        }
                      />
                    )}
                  </div>
                  <Disclosure
                    variant="text-action"
                    title={<> {t("settings.modelSettings.advancedParameters")}</>}
                  >
                    <div className="settings-field-pair mt-3">
                      <label>
                        {t("settings.modelSettings.maximumOutputTokens")}
                        <Input
                          type="number"
                          min={1}
                          step={1}
                          value={provider.parameters.maxOutputTokens ?? ""}
                          onChange={(event) =>
                            edit({
                              parameters: {
                                ...provider.parameters,
                                maxOutputTokens:
                                  event.target.value === "" ? null : Number(event.target.value),
                              },
                            })
                          }
                        />
                      </label>
                    </div>
                  </Disclosure>
                </fieldset>
              ) : null}
            </div>
            {!picker && current !== CHATGPT && !provider && (
              <EmptySettings>
                {state.loading
                  ? t("settings.modelSettings.loadingProviders")
                  : t("settings.modelSettings.selectAProviderOnTheLeftOr")}
              </EmptySettings>
            )}
          </div>
          {showSaveFooter && (
            <div className="provider-save-actions" data-dirty={dirty ? "true" : "false"}>
              <div
                role="status"
                aria-label={t("settings.modelSettings.configurationStatus")}
                className="provider-save-status"
              >
                {busy ? (
                  <span>{t("settings.modelSettings.saving")}</span>
                ) : dirty ? (
                  <>
                    <span className="provider-dirty-dot" aria-hidden="true" />
                    <span className="provider-save-dirty-label">
                      {t("settings.modelSettings.unsavedChanges")}
                    </span>
                  </>
                ) : (
                  <>
                    {configurationStatusContent && <span>{configurationStatusContent}</span>}
                    {retryApplyButton}
                  </>
                )}
              </div>
              <div className="provider-save-buttons">
                {dirty && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      provider.id ? navigate(discard) : choose(items[0]?.id ?? CHATGPT)
                    }
                  >
                    {t("settings.modelSettings.cancelChanges")}
                  </Button>
                )}
                <Button
                  type="button"
                  disabled={busy || !dirty}
                  onClick={() =>
                    void run(async () => {
                      await save();
                    })
                  }
                >
                  {busy ? t("settings.modelSettings.saving2") : t("settings.modelSettings.save")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
      {modelDraft && provider && (
        <ModelEditor
          model={modelDraft.model}
          editing={modelDraft.index >= 0}
          ids={provider.models
            .filter((_: Data, i: number) => i !== modelDraft.index)
            .map((m: Data) => m.id)}
          onClose={() => setModelDraft(null)}
          onSave={(model) => {
            const models = [...provider.models];
            if (modelDraft.index < 0) models.push(model);
            else models[modelDraft.index] = model;
            edit({ models });
            setModelDraft(null);
          }}
        />
      )}

      {resetStorageOpen && (
        <SettingsDialog
          className="settings-confirm-dialog"
          title={t("settings.modelSettings.resetCredentialStorageTitle")}
          description={t("settings.modelSettings.resetCredentialStorageDescription")}
          onClose={() => setResetStorageOpen(false)}
          busy={busy}
        >
          <InlineFeedback layout="stacked" {...feedbackProps(t, error, undefined)} />
          <DialogFooter className="mt-1">
            <Button
              variant="outline"
              className="min-w-22"
              disabled={busy}
              onClick={() => setResetStorageOpen(false)}
            >
              {t("settings.modelSettings.cancel")}
            </Button>
            <Button
              variant="destructive"
              className="min-w-22"
              disabled={busy || typeof state.value?.revision !== "string"}
              onClick={() => void resetStorage()}
            >
              {busy
                ? t("settings.modelSettings.resettingStorage")
                : t("settings.modelSettings.confirmResetStorage")}
            </Button>
          </DialogFooter>
        </SettingsDialog>
      )}

      {remove && (
        <SettingsDialog
          className="settings-confirm-dialog"
          title={t("settings.modelSettings.removeProvider")}
          description={t("settings.modelSettings.afterRemovingValueTasksUsingThisProvider", {
            value0: remove.name,
          })}
          onClose={() => setRemove(null)}
          busy={busy}
        >
          <InlineFeedback layout="stacked" {...feedbackProps(t, error, undefined)} />
          <DialogFooter className="mt-1">
            <Button
              variant="outline"
              className="min-w-22"
              disabled={busy}
              onClick={() => setRemove(null)}
            >
              {t("settings.modelSettings.cancel")}
            </Button>
            <Button
              variant="destructive"
              className="min-w-22"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api({
                    operation: "removeAndApply",
                    id: remove.id,
                    expectedRevision: state.value?.revision,
                  });
                  setRemove(null);
                  select({
                    id:
                      items.find((item) => item.id !== remove.id)?.id ??
                      (accountEnabled ? CHATGPT : null),
                  });
                  await state.refresh();
                })
              }
            >
              {busy ? t("settings.modelSettings.removing") : t("settings.modelSettings.remove")}
            </Button>
          </DialogFooter>
        </SettingsDialog>
      )}
    </div>
  );
}
