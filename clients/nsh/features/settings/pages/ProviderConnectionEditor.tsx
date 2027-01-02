import { Text, View, colorScheme, computed, signal } from "nsh";
import { Icon } from "nsh-icon";
import {
  Bot,
  Boxes,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  Server,
  Trash2,
  Zap,
} from "nsh-icon-lucide";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import type {
  WorkbenchProviderDefinition,
  WorkbenchProviderDraft,
} from "../../../../client-ts/generated/host-protocol";
import { needsBaseUrlVersionHint } from "../../../../client-ts/src/provider-helpers/index.ts";
import { SettingsGroup, SettingsNotice, SettingsRow } from "../../../components/settings-kit";
import { tr } from "../../../shared/i18n";
import { openExternalUrl, validateHttpUrl } from "../../../shared/urls";
import { iconClassFor } from "../../../ui-kit/design";
import { FloatingPopover } from "../../../ui-kit/SurfacePrimitives";
import type { EditableModel, ProviderEditor } from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";

export function protocolLabel(protocol: string | undefined): string {
  if (protocol === "responses") return "OpenAI Responses";
  if (protocol === "chatCompletions") return "OpenAI Chat Completions";
  return protocol ? protocol : tr("Standard");
}

export function extractHost(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return raw.replace(/^https?:\/\//i, "").split("/")[0] || raw;
  }
}

export function providerCopy(locale: SharedSettingsPageContext["locale"]) {
  const zh = locale() === "zh-CN";
  return {
    alibaba: zh ? "通义千问（DashScope）" : "Qwen (DashScope)",
    custom: zh ? "连接兼容 OpenAI 的服务或本地代理" : "Connect an OpenAI-compatible service or local proxy",
    vault: zh ? "凭据存储" : "Credential storage",
    setup: zh ? "需配置密钥" : "Needs key",
    saved: zh ? "已存密钥" : "Key saved",
    configured: zh ? "已配置" : "Configured",
    replace: zh ? "替换密钥…" : "Replace key…",
  };
}

export function templateIcon(tpl: { id?: string; icon?: string | null }) {
  if (tpl.id === "custom-compatible") return Plus;
  if (tpl.id === "chatgpt-siwc") return Boxes;
  switch (tpl.icon) {
    case "model-provider-alibaba-cloud.png":
      return Cloud;
    case "model-provider-openai.png":
      return Bot;
    case "model-provider-xai.png":
      return Zap;
    default:
      return Server;
  }
}

export function isCustomCompatibleProvider(provider: {
  id?: string;
  connection?: { definitionId?: string | null } | null;
}): boolean {
  const defId = provider.connection?.definitionId;
  return defId === "custom-compatible" || provider.id === "custom-compatible";
}

export function providerBadgeIcon(provider: {
  id?: string;
  icon?: string | null;
  connection?: { definitionId?: string | null } | null;
}): string {
  const defId = provider.connection?.definitionId ?? provider.id;
  if (defId === "chatgpt-siwc") return Boxes;
  if (defId === "openai" || defId === "openai-api" || provider.icon === "model-provider-openai.png") {
    return Bot;
  }
  if (
    defId === "alibaba" ||
    defId === "alibaba-intl" ||
    provider.icon === "model-provider-alibaba-cloud.png"
  ) {
    return Cloud;
  }
  if (defId === "xai" || defId === "xai-api" || provider.icon === "model-provider-xai.png") {
    return Zap;
  }
  return Server;
}

export function providerMonogram(provider: { id?: string; name?: string | null }): string {
  const raw = (provider.name || provider.id || "AI").trim();
  const tokensList = raw
    .split(/[\s\-_/]+/)
    .map((part) => part.replace(/[^a-zA-Z0-9]/g, ""))
    .filter(Boolean);
  if (tokensList.length >= 2) {
    return (tokensList[0][0] + tokensList[1][0]).toUpperCase();
  }
  const single = tokensList[0] ?? raw.slice(0, 2);
  return single.slice(0, 2).toUpperCase() || "AI";
}

/**
 * Add Custom Provider modal triggered by the `+` icon button in the left column.
 * Supports OpenAI Chat Completions / OpenAI Responses, Base URL with live
 * `needsBaseUrlVersionHint` amber hint, and optional API key.
 */
export function AddCustomProviderDialog(props: {
  open: () => boolean;
  locale: SharedSettingsPageContext["locale"];
  saving: () => boolean;
  onSubmit: (payload: {
    draft: WorkbenchProviderDraft;
    authentication: "apiKey" | "none";
    apiKey?: string;
  }) => Promise<boolean>;
  onClose: () => void;
}) {
  const nameDraft = signal("");
  const protocolDraft = signal<"chatCompletions" | "responses">("chatCompletions");
  const baseUrlDraft = signal("");
  const apiKeyDraft = signal("");
  const formError = signal("");

  const l = (en: string, zh: string) => (props.locale() === "zh-CN" ? zh : en);

  const reset = () => {
    nameDraft.set("");
    protocolDraft.set("chatCompletions");
    baseUrlDraft.set("");
    apiKeyDraft.set("");
    formError.set("");
  };

  const handleSubmit = async () => {
    const name = nameDraft().trim();
    const baseUrl = baseUrlDraft().trim();
    const key = apiKeyDraft().trim();
    if (!name) {
      formError.set(l("Enter a provider name.", "请输入供应商名称。"));
      return;
    }
    if (!/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(baseUrl)) {
      formError.set(l("Enter a valid http:// or https:// Base URL.", "请输入有效的 http:// 或 https:// 基础地址。"));
      return;
    }
    formError.set("");
    const ok = await props.onSubmit({
      draft: {
        name,
        baseUrl,
        protocol: protocolDraft(),
        enabled: true,
        models: [],
      },
      authentication: key ? "apiKey" : "none",
      ...(key ? { apiKey: key } : {}),
    });
    if (ok) {
      reset();
      props.onClose();
    }
  };

  return (
    <View>
      {() => {
        if (!props.open()) return null;

        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) {
                reset();
                props.onClose();
              }
            }}
          >
            <DialogContent testID="settings.models.addCustomDialog">
              <DialogHeader>
                <DialogTitle>{l("Add Custom Provider", "添加自定义供应商")}</DialogTitle>
                <DialogDescription>
                  {l(
                    "Connect an OpenAI-compatible gateway, proxy, or self-hosted server.",
                    "连接兼容 OpenAI 的网关、代理或自托管模型服务。",
                  )}
                </DialogDescription>
              </DialogHeader>

              <View class="gap-3">
                {() =>
                  formError() ? (
                    <SettingsNotice
                      testID="settings.models.addCustom.error"
                      tone="error"
                      compact
                      message={formError()}
                    />
                  ) : null
                }

                <View class="gap-1">
                  <Text class="text-xs font-semibold text-foreground">
                    {l("Provider Name", "供应商名称")}
                  </Text>
                  <Input
                    testID="settings.models.addCustom.name"
                    size="sm"
                    placeholder={l("e.g. Corporate Gateway", "例如：内部网关")}
                    value={nameDraft()}
                    onChange={(e) => nameDraft.set(e.value)}
                  />
                </View>

                <View class="gap-1">
                  <Text class="text-xs font-semibold text-foreground">
                    {l("Wire Protocol", "协议格式")}
                  </Text>
                  {() => (
                    <ToggleGroup
                      testID="settings.models.addCustom.protocol"
                      variant="outline"
                      size="sm"
                      value={[protocolDraft()]}
                      onChange={(e) => {
                        const next = e.value?.[0];
                        if (next === "chatCompletions" || next === "responses") {
                          protocolDraft.set(next);
                        }
                      }}
                    >
                      <ToggleGroupItem
                        value="chatCompletions"
                        testID="settings.models.addCustom.protocol.chatCompletions"
                      >
                        OpenAI Chat Completions
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="responses"
                        testID="settings.models.addCustom.protocol.responses"
                      >
                        OpenAI Responses
                      </ToggleGroupItem>
                    </ToggleGroup>
                  )}
                </View>

                <View class="gap-1">
                  <Text class="text-xs font-semibold text-foreground">{tr("Base URL")}</Text>
                  <Input
                    testID="settings.models.addCustom.baseUrl"
                    size="sm"
                    placeholder="https://api.example.com/v1"
                    value={baseUrlDraft()}
                    onChange={(e) => baseUrlDraft.set(e.value)}
                  />
                  {() =>
                    needsBaseUrlVersionHint(baseUrlDraft()) ? (
                      <Text
                        testID="settings.models.addCustom.baseUrlHint"
                        class="text-[11px] text-warning"
                      >
                        {l(
                          "Most OpenAI-compatible servers expect a /v1 path suffix (e.g. https://host/v1).",
                          "大多数兼容 OpenAI 的服务需要 /v1 路径后缀（例如 https://host/v1）。",
                        )}
                      </Text>
                    ) : null
                  }
                </View>

                <View class="gap-1">
                  <Text class="text-xs font-semibold text-foreground">
                    {l("API Key (optional)", "API 密钥（可选）")}
                  </Text>
                  <Input
                    testID="settings.models.addCustom.apiKey"
                    size="sm"
                    masked
                    placeholder={l("Leave empty for keyless local endpoints", "本地无需认证服务可留空")}
                    value={apiKeyDraft()}
                    onChange={(e) => apiKeyDraft.set(e.value)}
                  />
                </View>
              </View>

              <DialogFooter>
                {() => (
                  <View class="flex-row items-center justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      testID="settings.models.addCustom.cancel"
                      disabled={props.saving()}
                      onPress={() => {
                        reset();
                        props.onClose();
                      }}
                    >
                      {tr("Cancel")}
                    </Button>
                    <Button
                      variant="default"
                      size="sm"
                      testID="settings.models.addCustom.submit"
                      disabled={props.saving() || !nameDraft().trim() || !baseUrlDraft().trim()}
                      onPress={() => void handleSubmit()}
                    >
                      {props.saving() ? <Spinner size="xs" /> : null}
                      {l("Add provider", "添加供应商")}
                    </Button>
                  </View>
                )}
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

/**
 * Header `⚡ Test Connection` control:
 * - When >1 enabled models exist (and no unsaved edits), opens a searchable model-picker popover.
 * - When 1 model exists or dirty (`Save & Test`), probes directly on click.
 */
export function TestConnectionControl(props: {
  models: () => EditableModel[];
  dirty: () => boolean;
  probing: () => boolean;
  disabled: () => boolean;
  locale: SharedSettingsPageContext["locale"];
  onProbeModel: (modelId: string) => void;
  onSaveAndTest: () => void;
}) {
  const open = signal(false);
  const query = signal("");
  const l = (en: string, zh: string) => (props.locale() === "zh-CN" ? zh : en);

  return (
    <View>
      {() => {
        const scheme = colorScheme();
        const enabledModels = props.models().filter((m) => m.enabled !== false);
        const candidates = enabledModels.length > 0 ? enabledModels : props.models();
        const isDirty = props.dirty();
        const label = props.probing()
          ? tr("Testing…")
          : isDirty
            ? l("Save & Test", "保存并测试")
            : l("Test connection", "测试连接");

        if (isDirty || candidates.length <= 1) {
          return (
            <Button
              variant="outline"
              size="sm"
              testID="settings.models.probe"
              disabled={props.disabled() || props.probing()}
              onPress={() => {
                if (isDirty) {
                  props.onSaveAndTest();
                } else if (candidates[0]) {
                  props.onProbeModel(candidates[0].id);
                }
              }}
            >
              {props.probing() ? (
                <Spinner size="xs" />
              ) : (
                <Icon icon={Zap} size={13} class={iconClassFor(scheme, "default")} />
              )}
              {label}
            </Button>
          );
        }

        return (
          <FloatingPopover
            open={open()}
            placement="bottom"
            align="end"
            class="w-64 p-2 gap-2"
            onOpenChange={(ev) => {
              open.set(ev.open);
              if (!ev.open) query.set("");
            }}
            trigger={
              <Button
                variant="outline"
                size="sm"
                testID="settings.models.probe"
                disabled={props.disabled() || props.probing()}
              >
                {props.probing() ? (
                  <Spinner size="xs" />
                ) : (
                  <Icon icon={Zap} size={13} class={iconClassFor(scheme, "default")} />
                )}
                {label}
              </Button>
            }
          >
            <View testID="settings.models.probePopover" class="gap-2">
              <Input
                testID="settings.models.probePopover.search"
                size="sm"
                placeholder={l("Pick a model to test…", "选择要测试的模型…")}
                value={query()}
                onChange={(e) => query.set(e.value)}
              />
              <ScrollArea class="max-h-48">
                <View class="gap-0.5">
                  {() => {
                    const q = query().trim().toLowerCase();
                    const list = candidates.filter((m) =>
                      `${m.id} ${m.displayName ?? ""}`.toLowerCase().includes(q),
                    );
                    if (list.length === 0) {
                      return (
                        <Text class="text-xs text-muted-foreground px-2 py-1.5">
                          {l("No matching models.", "无匹配模型。")}
                        </Text>
                      );
                    }
                    return list.map((m) => (
                      <Button
                        variant="ghost"
                        size="sm"
                        testID={`settings.models.probeModel.${m.id}`}
                        class="w-full justify-start"
                        onPress={() => {
                          open.set(false);
                          query.set("");
                          props.onProbeModel(m.id);
                        }}
                      >
                        <Text class="text-xs text-foreground truncate">
                          {m.displayName?.trim() || m.id}
                        </Text>
                      </Button>
                    ));
                  }}
                </View>
              </ScrollArea>
            </View>
          </FloatingPopover>
        );
      }}
    </View>
  );
}

/**
 * Right-pane `Connection` inset card + collapsible `Advanced` section.
 */
export function ProviderConnectionEditor(props: {
  editor: ProviderEditor;
  definition?: WorkbenchProviderDefinition;
  isNew: boolean;
  isCustomOrClone: boolean;
  storedKey: boolean;
  fieldsDisabled: boolean;
  providerDisabled: boolean;
  writable: boolean;
  locked: boolean;
  saving: boolean;
  hasConflict: boolean;
  conflictModelId?: string;
  canClearDefault: boolean;
  fieldVersion: () => number;
  isDirty: () => boolean;
  secretInput: () => string;
  revealedKey: () => string;
  revealingKey: () => boolean;
  draftKeyVisible: () => boolean;
  canReveal: () => boolean;
  isKeyShown: () => boolean;
  editorError: () => string;
  probeStatus: () => string;
  locale: SharedSettingsPageContext["locale"];
  externalOpener?: SharedSettingsPageContext["externalOpener"];
  onFieldChange: () => void;
  onStructureChange: () => void;
  onSecretChange: (value: string) => void;
  onSecretBlur: () => void;
  onToggleReveal: () => void;
  onClearDefault: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onDuplicate: () => void;
  onDeleteProvider: () => void;
  onAuthChange: (auth: "apiKey" | "none") => void;
  advancedOpen: () => boolean;
  onToggleAdvanced: () => void;
}) {
  const l = (en: string, zh: string) => (props.locale() === "zh-CN" ? zh : en);
  const ed = props.editor;
  const def = props.definition;
  const isAzure = () =>
    def?.id === "azure-openai" || ed.draft.apiKeyHeader === "api-key";
  const regions = () => (def?.regions && def.regions.length > 1 ? def.regions : []);

  const name = computed(() => {
    void props.fieldVersion();
    return ed.draft.name;
  });
  const baseUrl = computed(() => {
    void props.fieldVersion();
    return ed.draft.baseUrl;
  });
  const apiVersion = computed(() => {
    void props.fieldVersion();
    return ed.draft.apiVersion ?? (isAzure() ? "2024-08-01-preview" : "");
  });
  const maxOutputTokens = computed(() => {
    void props.fieldVersion();
    const val = ed.draft.parameters?.maxOutputTokens;
    return val != null ? String(val) : "";
  });

  const activeRegionId = () => {
    const currentUrl = baseUrl().trim().replace(/\/+$/, "");
    const match = regions().find((r) => r.baseUrl.trim().replace(/\/+$/, "") === currentUrl);
    return match?.id ?? "";
  };

  const scheme = () => colorScheme();

  const handleOpenGetKey = () => {
    const raw = def?.getKeyUrl;
    if (!raw) return;
    const checked = validateHttpUrl(raw);
    if (!checked.ok) return;
    void openExternalUrl(checked.url, props.externalOpener);
  };

  const renderApiKeyBlock = (label: string) => (
    <View class="gap-1.5 py-2.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-medium text-foreground">{label}</Text>
        {def?.getKeyUrl ? (
          <Button
            variant="ghost"
            size="sm"
            testID="settings.models.getKey"
            onPress={handleOpenGetKey}
          >
            {l("Get a key", "获取密钥")}
            <Icon icon={ExternalLink} size={12} class={iconClassFor(scheme(), "muted")} />
          </Button>
        ) : null}
      </View>
      <View class="flex-row items-center gap-1.5">
        <Icon icon={KeyRound} size={13} class={iconClassFor(scheme(), "muted")} />
        <View class="flex-1 min-w-0">
          <Input
            testID="settings.models.editor.apiKey"
            size="sm"
            masked={!props.draftKeyVisible()}
            disabled={props.fieldsDisabled}
            placeholder={
              props.storedKey
                ? tr("Saved in credential store (replace…)")
                : tr("Enter API key…")
            }
            value={props.secretInput()}
            onChange={(e) => props.onSecretChange(e.value)}
            onBlur={props.onSecretBlur}
          />
        </View>
        <Button
          variant="outline"
          size="sm"
          testID="settings.models.editor.revealKey"
          disabled={!props.canReveal() || props.revealingKey() || props.providerDisabled}
          onBlur={props.onSecretBlur}
          onPress={props.onToggleReveal}
        >
          <Icon
            icon={props.isKeyShown() ? EyeOff : Eye}
            size={13}
            class={iconClassFor(scheme(), "default")}
          />
          {() => (props.isKeyShown() ? tr("Hide") : tr("Reveal"))}
        </Button>
      </View>
      {() =>
        !props.providerDisabled && props.revealedKey() ? (
          <View class="p-2 rounded-sm bg-muted">
            <Text testID="settings.models.keyPreview" class="text-xs text-foreground">
              {props.revealedKey()}
            </Text>
          </View>
        ) : null
      }
    </View>
  );

  return (
    <View testID="settings.models.providerEditorCard" class="gap-3">
      {/* Connection Inset Card */}
      <SettingsGroup
        testID="settings.models.connectionCard"
        title={l("Connection", "连接配置")}
      >
        <View class={props.providerDisabled ? "opacity-55" : ""}>
          {isAzure() ? (
            <View>
              <SettingsRow
                testID="settings.models.azureEndpointRow"
                title={l("Resource Endpoint", "资源端点")}
                description={l(
                  "Azure OpenAI resource or deployment URL.",
                  "Azure OpenAI 资源或部署地址。",
                )}
                detail={
                  <Input
                    testID="settings.models.editor.baseUrl"
                    accessibilityLabel={l("Resource Endpoint", "资源端点")}
                    size="sm"
                    disabled={props.fieldsDisabled}
                    placeholder="https://<resource>.openai.azure.com/openai/deployments/<deployment>"
                    value={baseUrl()}
                    onChange={(e) => {
                      ed.draft.baseUrl = e.value;
                      ed.draft.apiKeyHeader = "api-key";
                      props.onFieldChange();
                    }}
                  />
                }
              />
              {ed.authentication === "apiKey"
                ? renderApiKeyBlock(l("Azure API Key", "Azure API 密钥"))
                : null}
              <SettingsRow
                divider
                testID="settings.models.azureVersionRow"
                title={l("API Version", "API 版本")}
                control={
                  <View class="w-48">
                    <Input
                      testID="settings.models.editor.apiVersion"
                      accessibilityLabel={l("API Version", "API 版本")}
                      size="sm"
                      disabled={props.fieldsDisabled}
                      placeholder="2024-08-01-preview"
                      value={apiVersion()}
                      onChange={(e) => {
                        ed.draft.apiVersion = e.value.trim() || undefined;
                        props.onFieldChange();
                      }}
                    />
                  </View>
                }
              />
            </View>
          ) : (
            <View>
              {regions().length > 1 ? (
                <SettingsRow
                  testID="settings.models.regionRow"
                  title={l("Region", "区域")}
                  description={extractHost(baseUrl())}
                  control={
                    <ToggleGroup
                      testID="settings.models.editor.region"
                      variant="outline"
                      size="sm"
                      disabled={props.fieldsDisabled}
                      value={activeRegionId() ? [activeRegionId()] : []}
                      onChange={(e) => {
                        const nextId = e.value?.[0];
                        const chosen = regions().find((r) => r.id === nextId);
                        if (chosen) {
                          ed.draft.baseUrl = chosen.baseUrl;
                          props.onStructureChange();
                        }
                      }}
                    >
                      {regions().map((r) => (
                        <ToggleGroupItem
                          value={r.id}
                          testID={`settings.models.editor.region.${r.id}`}
                        >
                          {r.name}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  }
                />
              ) : null}

              {ed.authentication === "apiKey" ? (
                renderApiKeyBlock(tr("API Key"))
              ) : (
                <SettingsRow
                  divider={regions().length > 1}
                  title={tr("Base URL")}
                  description={l(
                    "Local runtime — no API key required.",
                    "本地模型服务，无需配置 API 密钥。",
                  )}
                  detail={
                    <View class="gap-1">
                      <Input
                        testID="settings.models.editor.baseUrl"
                        accessibilityLabel={tr("Base URL")}
                        size="sm"
                        disabled={props.fieldsDisabled}
                        placeholder="http://localhost:11434/v1"
                        value={baseUrl()}
                        onChange={(e) => {
                          ed.draft.baseUrl = e.value;
                          props.onFieldChange();
                        }}
                      />
                      {() =>
                        needsBaseUrlVersionHint(baseUrl()) ? (
                          <Text
                            testID="settings.models.baseUrlHint"
                            class="text-[11px] text-warning"
                          >
                            {l(
                              "Most OpenAI-compatible servers expect a /v1 path suffix.",
                              "大多数兼容 OpenAI 的服务需要 /v1 路径后缀。",
                            )}
                          </Text>
                        ) : null
                      }
                    </View>
                  }
                />
              )}
            </View>
          )}
        </View>
      </SettingsGroup>

      {/* Conflict / Error / Probe Status Notices */}
      {props.hasConflict && props.conflictModelId ? (
        <SettingsNotice
          tone="warning"
          compact
          message={l(
            `Clear the saved default ${props.conflictModelId} before saving this change.`,
            `请先清除已保存的默认模型 ${props.conflictModelId}，再保存本次更改。`,
          )}
          action={
            <Button
              variant="outline"
              size="sm"
              testID="settings.models.clearDefault"
              disabled={!props.canClearDefault}
              onPress={props.onClearDefault}
            >
              {l("Clear default", "清除默认模型")}
            </Button>
          }
        />
      ) : null}

      {() =>
        props.editorError() ? (
          <SettingsNotice
            testID="settings.models.error"
            tone="error"
            compact
            message={props.editorError()}
          />
        ) : !props.isDirty() && props.probeStatus() ? (
          <SettingsNotice
            testID="settings.models.probeResult"
            tone="success"
            compact
            message={props.probeStatus()}
          />
        ) : null
      }

      {/* Inline Save / Discard Bar (appears when dirty or setting up new provider) */}
      {() =>
        props.isDirty() || props.isNew ? (
          <View
            testID="settings.models.editorActions"
            class="flex-row items-center justify-end gap-2"
          >
            {props.isDirty() ? (
              <Text
                testID="settings.models.dirtyBadge"
                class="text-[11px] font-medium text-warning"
              >
                {tr("Unsaved")}
              </Text>
            ) : null}
            {props.isDirty() ? (
              <Button
                variant="ghost"
                size="sm"
                testID="settings.models.discard"
                disabled={props.saving}
                onPress={props.onDiscard}
              >
                {tr("Discard")}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              testID="settings.models.saveProvider"
              disabled={
                !props.writable ||
                props.locked ||
                props.saving ||
                props.hasConflict ||
                (!props.isDirty() && !props.isNew)
              }
              onPress={props.onSave}
            >
              {props.saving ? <Spinner size="xs" /> : null}
              {props.isNew ? l("Save & Enable", "保存并启用") : tr("Save")}
            </Button>
          </View>
        ) : null
      }

      {/* Collapsible Advanced Section */}
      <View class="gap-2">
        <Button
          variant="ghost"
          size="sm"
          expandable
          expanded={props.advancedOpen()}
          testID="settings.models.advancedToggle"
          onPress={props.onToggleAdvanced}
          class="self-start px-1"
        >
          <Icon
            icon={props.advancedOpen() ? ChevronDown : ChevronRight}
            size={13}
            class={iconClassFor(scheme(), "muted")}
          />
          <Text class="text-xs font-medium text-muted-foreground">
            {l("Advanced", "高级选项")}
          </Text>
        </Button>

        {() =>
          props.advancedOpen() ? (
            <SettingsGroup
              testID="settings.models.advancedSection"
              title={l("Advanced", "高级选项")}
            >
              <SettingsRow
                title={tr("Provider Name")}
                detail={
                  <Input
                    testID="settings.models.editor.name"
                    accessibilityLabel={l("Provider name", "供应商名称")}
                    size="sm"
                    disabled={props.fieldsDisabled}
                    value={name()}
                    onChange={(e) => {
                      ed.draft.name = e.value;
                      props.onFieldChange();
                    }}
                  />
                }
              />

              {!isAzure() && ed.authentication === "apiKey" ? (
                <SettingsRow
                  divider
                  title={tr("Base URL")}
                  detail={
                    <View class="gap-1">
                      <Input
                        testID="settings.models.editor.baseUrl"
                        accessibilityLabel={tr("Base URL")}
                        size="sm"
                        disabled={props.fieldsDisabled}
                        placeholder="https://api.openai.com/v1"
                        value={baseUrl()}
                        onChange={(e) => {
                          ed.draft.baseUrl = e.value;
                          props.onFieldChange();
                        }}
                      />
                      {() =>
                        needsBaseUrlVersionHint(baseUrl()) ? (
                          <Text
                            testID="settings.models.baseUrlHint"
                            class="text-[11px] text-warning"
                          >
                            {l(
                              "Most OpenAI-compatible servers expect a /v1 path suffix.",
                              "大多数兼容 OpenAI 的服务需要 /v1 路径后缀。",
                            )}
                          </Text>
                        ) : null
                      }
                    </View>
                  }
                />
              ) : null}

              <SettingsRow
                divider
                title={l("Wire Protocol", "协议格式")}
                control={
                  <ToggleGroup
                    testID="settings.models.editor.protocol"
                    variant="outline"
                    size="sm"
                    disabled={props.fieldsDisabled}
                    value={[ed.draft.protocol]}
                    onChange={(e) => {
                      const next = e.value?.[0];
                      if (next === "responses" || next === "chatCompletions") {
                        ed.draft.protocol = next;
                        props.onStructureChange();
                      }
                    }}
                  >
                    <ToggleGroupItem value="chatCompletions">
                      OpenAI Chat Completions
                    </ToggleGroupItem>
                    <ToggleGroupItem value="responses">
                      OpenAI Responses
                    </ToggleGroupItem>
                  </ToggleGroup>
                }
              />

              <SettingsRow
                divider
                title={tr("Authentication")}
                control={
                  <ToggleGroup
                    testID="settings.models.editor.authMode"
                    variant="outline"
                    size="sm"
                    disabled={props.fieldsDisabled}
                    value={[ed.authentication]}
                    onChange={(e) => {
                      const next = e.value?.[0] === "none" ? "none" : "apiKey";
                      props.onAuthChange(next);
                    }}
                  >
                    <ToggleGroupItem value="apiKey" testID="settings.models.editor.auth.apiKey">
                      {tr("API Key")}
                    </ToggleGroupItem>
                    <ToggleGroupItem value="none" testID="settings.models.editor.auth.none">
                      {l("No authentication", "无需认证")}
                    </ToggleGroupItem>
                  </ToggleGroup>
                }
              />

              <SettingsRow
                divider
                title={l("Max Output Tokens", "默认最大输出 Token")}
                description={l(
                  "Optional provider-level upper bound unless overridden per model.",
                  "可选的供应商级输出上限，未设置时由模型自行决定。",
                )}
                control={
                  <View class="w-32">
                    <Input
                      testID="settings.models.editor.maxOutputTokens"
                      accessibilityLabel={l("Max Output Tokens", "默认最大输出 Token")}
                      size="sm"
                      disabled={props.fieldsDisabled}
                      placeholder={l("Default", "默认")}
                      value={maxOutputTokens()}
                      onChange={(e) => {
                        const raw = e.value.trim();
                        if (!raw) {
                          ed.draft.parameters = {
                            ...ed.draft.parameters,
                            maxOutputTokens: undefined,
                          };
                          props.onFieldChange();
                          return;
                        }
                        const parsed = Number(raw);
                        if (Number.isSafeInteger(parsed) && parsed > 0) {
                          ed.draft.parameters = {
                            ...ed.draft.parameters,
                            maxOutputTokens: parsed,
                          };
                          props.onFieldChange();
                        }
                      }}
                    />
                  </View>
                }
              />

              {!props.isNew ? (
                <SettingsRow
                  divider
                  testID="settings.models.duplicateRow"
                  title={l("Duplicate instance", "复制供应商实例")}
                  description={l(
                    "Create another instance with its own API key or custom endpoint.",
                    "创建一个独立实例，可配置不同的 API 密钥或端点。",
                  )}
                  control={
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.duplicateProvider"
                      disabled={!props.writable || props.locked || props.saving}
                      onPress={props.onDuplicate}
                    >
                      <Icon icon={Copy} size={13} class={iconClassFor(scheme(), "default")} />
                      {l("Duplicate instance", "复制实例")}
                    </Button>
                  }
                />
              ) : null}

              {!props.isNew ? (
                <View testID="settings.models.dangerZone">
                  <SettingsRow
                    divider
                    title={
                      props.isCustomOrClone
                        ? l("Remove custom provider", "移除自定义供应商")
                        : tr("Delete provider")
                    }
                    control={
                      <Button
                        variant="destructive"
                        size="sm"
                        testID="settings.models.deleteProvider"
                        disabled={!props.writable || props.locked || props.saving}
                        onPress={props.onDeleteProvider}
                      >
                        <Icon icon={Trash2} size={13} class={iconClassFor(scheme(), "inverted")} />
                        {l("Remove provider", "移除供应商")}
                      </Button>
                    }
                  />
                </View>
              ) : null}
            </SettingsGroup>
          ) : null
        }
      </View>
    </View>
  );
}
