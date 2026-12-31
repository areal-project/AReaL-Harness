import { Text, View, colorScheme, computed, signal } from "nsh";
import { Icon } from "nsh-icon";
import {
  Bot,
  Boxes,
  ChevronDown,
  ChevronRight,
  Cloud,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wifi,
  Zap,
} from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Separator,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import type { WorkbenchProviderDefinition } from "../../../../client-ts/generated/host-protocol";
import { SettingsNotice, SettingsRow, SettingsSwitch } from "../../../components/settings-kit";
import { tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import type { ProviderEditor } from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";

export function protocolLabel(protocol: string | undefined): string {
  if (protocol === "responses") return "Responses API";
  if (protocol === "chatCompletions") return "Chat Completions";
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
    alibaba: zh ? "阿里云百炼（国际）" : "Alibaba Cloud Model Studio (International)",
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

/**
 * 已保存供应商行徽章图标：严格与模板选择器 `templateIcon` 分离，
 * 自定义兼容端点永不渲染 `+`（Plus）图标。
 */
export function providerBadgeIcon(provider: {
  id?: string;
  icon?: string | null;
  connection?: { definitionId?: string | null } | null;
}): string {
  const defId = provider.connection?.definitionId ?? provider.id;
  if (defId === "chatgpt-siwc") return Boxes;
  if (defId === "openai" || provider.icon === "model-provider-openai.png") return Bot;
  if (
    defId === "alibaba" ||
    defId === "alibaba-intl" ||
    provider.icon === "model-provider-alibaba-cloud.png"
  ) {
    return Cloud;
  }
  if (defId === "xai" || provider.icon === "model-provider-xai.png") return Zap;
  return Server;
}

/** 为自定义兼容供应商生成 2 字符紧凑字母徽章（如 Arena -> AR、Arena-2 -> A2、Theta -> TH）。 */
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

export function ProviderTemplatePickerDialog(props: {
  open: () => boolean;
  copy: SharedSettingsPageContext["copy"];
  locale: SharedSettingsPageContext["locale"];
  templates: () => WorkbenchProviderDefinition[];
  onPick: (tpl: WorkbenchProviderDefinition) => void;
  onClose: () => void;
}) {
  const query = signal("");

  return (
    <View>
      {() => {
        if (!props.open()) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const copy = props.copy().models;
        const labels = providerCopy(props.locale);
        const list = props.templates().map((t) => {
          if (t.id === "custom-compatible") return { ...t, name: copy.customName };
          if (t.id === "alibaba-intl") return { ...t, name: labels.alibaba };
          return t;
        });
        const sections = [
          { title: copy.customGroup, items: list.filter((t) => t.id === "custom-compatible") },
          { title: tr("Subscription"), items: list.filter((t) => t.id === "chatgpt-siwc") },
          {
            title: copy.apiGroup,
            items: list.filter((t) => t.id !== "custom-compatible" && t.id !== "chatgpt-siwc"),
          },
        ];
        const matches = (tpl: WorkbenchProviderDefinition) =>
          [tpl.name, tpl.id, tpl.baseUrl].some((value) =>
            value.toLowerCase().includes(query().trim().toLowerCase()),
          );

        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) {
                query.set("");
                props.onClose();
              }
            }}
          >
            <DialogContent testID="settings.models.templatePicker">
              <DialogHeader>
                <DialogTitle>{tr("Add Provider")}</DialogTitle>
                <DialogDescription>
                  {props.locale() === "zh-CN"
                    ? "选择 API 预设、订阅或自定义兼容 OpenAI 端点。"
                    : "Choose an API preset, subscription, or custom OpenAI-compatible endpoint."}
                </DialogDescription>
              </DialogHeader>

              <View class="gap-2.5">
                <Input
                  testID="settings.models.templatePicker.search"
                  accessibilityLabel={tr("Search templates…")}
                  size="sm"
                  placeholder={tr("Search templates…")}
                  value={query()}
                  onChange={(e) => query.set(e.value)}
                />
                <ScrollArea class="max-h-[360px]">
                  <View class="gap-1.5 pr-1">
                    {() =>
                      !list.some(matches) ? (
                        <Text class="text-xs text-muted-foreground">
                          {tr("No matching provider templates.")}
                        </Text>
                      ) : (
                        sections.flatMap(({ title, items }) =>
                          items.some(matches)
                            ? [
                                <Text class="text-xs font-medium pt-1 text-muted-foreground">
                                  {title}
                                </Text>,
                                ...items.filter(matches).map((tpl) => (
                                  <Button
                                    variant="outline"
                                    size="md"
                                    testID={`settings.models.template.${tpl.id}`}
                                    accessibilityLabel={tpl.name}
                                    onPress={() => {
                                      query.set("");
                                      props.onPick(tpl);
                                    }}
                                    class="w-full h-[52px] justify-between px-2.5"
                                  >
                                    <Icon
                                      icon={templateIcon(tpl)}
                                      size={16}
                                      class={iconClassFor(scheme, "default")}
                                    />
                                    <View class="flex-1 min-w-0 items-start gap-0.5">
                                      <Text
                                        style={{
                                          fontSize: tokens.typography.meta,
                                          fontWeight: "600",
                                          color: palette.text,
                                          numberOfLines: 1,
                                          textOverflow: "ellipsis",
                                        }}
                                      >
                                        {tpl.name}
                                      </Text>
                                      <Text
                                        style={{
                                          fontSize: tokens.typography.micro,
                                          color: palette.muted,
                                          numberOfLines: 1,
                                          textOverflow: "ellipsis",
                                        }}
                                      >
                                        {tpl.id === "chatgpt-siwc"
                                          ? tr("Sign in with ChatGPT account subscription")
                                          : tpl.id === "custom-compatible"
                                            ? labels.custom
                                            : `${protocolLabel(tpl.protocol)} · ${extractHost(tpl.baseUrl) || tr("Custom URL")}`}
                                      </Text>
                                    </View>
                                    {tpl.kind === "api" && tpl.models.length > 0 ? (
                                      <Text class="text-[11px] text-muted-foreground">
                                        {copy.modelCount(tpl.models.length)}
                                      </Text>
                                    ) : null}
                                  </Button>
                                )),
                              ]
                            : [],
                        )
                      )
                    }
                  </View>
                </ScrollArea>
              </View>

              <DialogFooter>
                <Button
                  variant="ghost"
                  size="sm"
                  testID="settings.models.templatePicker.cancel"
                  onPress={() => {
                    query.set("");
                    props.onClose();
                  }}
                >
                  {tr("Cancel")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

export function DiscoveredModelsDialog(props: {
  result: () => { models: string[] } | null;
  configuredIds: () => Set<string>;
  selected: () => string[];
  search: () => string;
  disabled: () => boolean;
  copy: SharedSettingsPageContext["copy"];
  onSearchChange: (value: string) => void;
  onSelectedChange: (next: string[]) => void;
  onAddSelected: () => void;
  onDismiss: () => void;
}) {
  return (
    <View>
      {() => {
        const res = props.result();
        if (!res) return null;
        const palette = surfacePalette(colorScheme());
        const copy = props.copy().models;
        const matches = () => {
          const filter = props.search().trim().toLowerCase();
          return res.models.filter((id) => id.toLowerCase().includes(filter));
        };
        const candidates = () => {
          const configured = props.configuredIds();
          return matches().filter((id) => !configured.has(id));
        };
        const allSelected = () => {
          const selectedSet = new Set(props.selected());
          const cands = candidates();
          return cands.length > 0 && cands.every((id) => selectedSet.has(id));
        };

        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) props.onDismiss();
            }}
          >
            <DialogContent testID="settings.models.discoveredPanel">
              <DialogHeader>
                <DialogTitle>{tr("Discovered Models ({0})", res.models.length)}</DialogTitle>
                <DialogDescription>
                  {"Select models to add to this provider."}
                </DialogDescription>
              </DialogHeader>

              <View class="gap-2.5">
                <View class="flex-row items-center gap-2">
                  <View class="flex-1 min-w-0">
                    <Input
                      testID="settings.models.discoverySearch"
                      size="sm"
                      placeholder={tr("Filter models…")}
                      value={props.search()}
                      onChange={(e) => props.onSearchChange(e.value)}
                    />
                  </View>
                  <Button
                    testID="settings.models.toggleDiscovered"
                    variant="outline"
                    size="sm"
                    disabled={props.disabled() || !candidates().length}
                    onPress={() => {
                      if (props.disabled()) return;
                      const next = new Set(props.selected());
                      const clear = allSelected();
                      for (const id of candidates()) {
                        if (clear) next.delete(id);
                        else next.add(id);
                      }
                      props.onSelectedChange([...next]);
                    }}
                  >
                    {() => (allSelected() ? copy.clear : copy.selectAll)}
                  </Button>
                </View>

                <ScrollArea class="max-h-[260px]">
                  <View class="gap-1.5 pr-1">
                    {() => {
                      const list = matches();
                      const configured = props.configuredIds();
                      const selectedSet = new Set(props.selected());
                      if (!list.length) {
                        return (
                          <Text class="text-xs text-muted-foreground">
                            {copy.noMatches}
                          </Text>
                        );
                      }
                      return list.map((mid) => {
                        const checked = selectedSet.has(mid);
                        const exists = configured.has(mid);
                        return (
                          <View class="flex-row items-center justify-between gap-2 py-0.5">
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <Checkbox
                                testID={`settings.models.discovered.${mid}`}
                                checked={checked}
                                disabled={props.disabled() || exists}
                                onChange={(e) => {
                                  if (props.disabled()) return;
                                  const next = e.checked
                                    ? [...props.selected(), mid]
                                    : props.selected().filter((x) => x !== mid);
                                  props.onSelectedChange(next);
                                }}
                              />
                              <Text
                                style={{
                                  fontSize: tokens.typography.meta,
                                  color: exists ? palette.muted : palette.text,
                                  numberOfLines: 1,
                                  textOverflow: "ellipsis",
                                }}
                              >
                                {mid}
                              </Text>
                            </View>
                            {exists ? <Badge variant="secondary">{tr("Added")}</Badge> : null}
                          </View>
                        );
                      });
                    }}
                  </View>
                </ScrollArea>
              </View>

              <DialogFooter>
                <Button variant="ghost" size="sm" onPress={props.onDismiss}>
                  {tr("Dismiss")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="settings.models.addDiscovered"
                  disabled={props.disabled() || props.selected().length === 0}
                  onPress={props.onAddSelected}
                >
                  {() => tr("Add Selected ({0})", props.selected().length)}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

export function ProviderConnectionEditor(props: {
  editor: ProviderEditor;
  isNew: boolean;
  storedKey: boolean;
  fieldsDisabled: boolean;
  providerDisabled: boolean;
  writable: boolean;
  locked: boolean;
  saving: boolean;
  probing: boolean;
  discovering: boolean;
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
  onFieldChange: () => void;
  onStructureChange: () => void;
  onSecretChange: (value: string) => void;
  onSecretBlur: () => void;
  onToggleReveal: () => void;
  onClearDefault: () => void;
  onProbe: () => void;
  onSaveAndTest: () => void;
  onDiscover: () => void;
  onDiscard: () => void;
  onCancelNew: () => void;
  onSave: () => void;
  onDeleteProvider: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onAuthChange: (auth: "apiKey" | "none") => void;
  advancedOpen: () => boolean;
  onToggleAdvanced: () => void;
  onDoneEditing?: () => void;
}) {
  const l = (en: string, zh: string) => (props.locale() === "zh-CN" ? zh : en);
  const field = (key: "name" | "baseUrl") => {
    void props.fieldVersion();
    return props.editor.draft[key];
  };

  const name = computed(() => field("name"));
  const baseUrl = computed(() => field("baseUrl"));
  const scheme = () => colorScheme();
  const palette = () => surfacePalette(scheme());
  const ed = props.editor;

  return (
    <View testID="settings.models.providerEditorCard" class="gap-3 pt-1">
      <View class="gap-3">
        {props.isNew ? (
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-sm font-semibold text-foreground">
              {() => field("name") || tr("New Provider")}
            </Text>
            <Button
              testID="settings.models.cancelSetup"
              variant="ghost"
              size="sm"
              disabled={props.saving}
              onPress={props.onCancelNew}
            >
              {tr("Cancel")}
            </Button>
          </View>
        ) : null}

        <View
          testID="settings.models.editorFields"
          class={props.providerDisabled ? "gap-2.5 opacity-55" : "gap-2.5"}
        >
          <View class="flex-row gap-2.5">
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-[11px] font-semibold text-muted-foreground">
                {tr("Provider Name")}
              </Text>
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
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-[11px] font-semibold text-muted-foreground">
                {tr("Base URL")}
              </Text>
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
            </View>
          </View>

          {ed.authentication === "apiKey" ? (
            <View class="gap-1">
              <Text class="text-[11px] font-semibold text-muted-foreground">
                {tr("API Key")}
              </Text>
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
            </View>
          ) : null}
        </View>

        {() =>
          !props.providerDisabled && props.revealedKey() ? (
            <View class="p-2.5 rounded-sm bg-muted">
              <Text testID="settings.models.keyPreview" class="text-xs text-foreground">
                {props.revealedKey()}
              </Text>
            </View>
          ) : null
        }

        {/* Advanced disclosure: API format, Authentication, Enable provider, Delete provider */}
        <View class="gap-2">
          <Button
            variant="ghost"
            size="sm"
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
              <View
                testID="settings.models.advancedSection"
                class="gap-2.5 pl-3 border-l border-border"
              >
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {l("API format", "API 格式")}
                  </Text>
                  <ToggleGroup
                    testID="settings.models.editor.protocol"
                    variant="outline"
                    size="xs"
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
                    <ToggleGroupItem
                      value="chatCompletions"
                      style={
                        ed.draft.protocol === "chatCompletions"
                          ? { backgroundColor: palette().userBubble }
                          : undefined
                      }
                    >
                      Chat Completions
                    </ToggleGroupItem>
                    <ToggleGroupItem
                      value="responses"
                      style={
                        ed.draft.protocol === "responses"
                          ? { backgroundColor: palette().userBubble }
                          : undefined
                      }
                    >
                      Responses
                    </ToggleGroupItem>
                  </ToggleGroup>
                </View>

                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {tr("Authentication")}
                  </Text>
                  <ToggleGroup
                    testID="settings.models.editor.authMode"
                    variant="outline"
                    size="xs"
                    disabled={props.fieldsDisabled}
                    value={[ed.authentication]}
                    onChange={(e) => {
                      const next = e.value?.[0] === "none" ? "none" : "apiKey";
                      props.onAuthChange(next);
                    }}
                  >
                    <ToggleGroupItem
                      value="apiKey"
                      testID="settings.models.editor.auth.apiKey"
                      style={
                        ed.authentication === "apiKey"
                          ? { backgroundColor: palette().userBubble }
                          : undefined
                      }
                    >
                      {tr("API Key")}
                    </ToggleGroupItem>
                    <ToggleGroupItem
                      value="none"
                      testID="settings.models.editor.auth.none"
                      style={
                        ed.authentication === "none"
                          ? { backgroundColor: palette().userBubble }
                          : undefined
                      }
                    >
                      {l("No authentication", "无需认证")}
                    </ToggleGroupItem>
                  </ToggleGroup>
                </View>

                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {l("Enable provider", "启用供应商")}
                  </Text>
                  <SettingsSwitch
                    testID="settings.models.editor.enabled"
                    accessibilityLabel={l("Enable provider", "启用供应商")}
                    size="sm"
                    checked={ed.draft.enabled !== false}
                    disabled={!props.writable || props.locked}
                    onChange={(e) => props.onToggleEnabled(e.checked)}
                  />
                </View>

                {!props.isNew ? (
                  <View
                    testID="settings.models.dangerZone"
                    class="pt-1 border-t border-border"
                  >
                    <SettingsRow
                      title={tr("Delete provider")}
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
              </View>
            ) : null
          }
        </View>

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

        <Separator />

        {/* Footer: Left = Test / Save & Test + Fetch models; Right = Unsaved + Discard + Save */}
        <View
          testID="settings.models.editorActions"
          class="flex-row flex-wrap items-center justify-between gap-2"
        >
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              testID="settings.models.probe"
              disabled={
                props.probing ||
                props.saving ||
                props.locked ||
                props.providerDisabled ||
                props.hasConflict ||
                ((props.isDirty() || props.isNew) && !props.writable)
              }
              onPress={() =>
                props.isDirty() || props.isNew ? props.onSaveAndTest() : props.onProbe()
              }
            >
              <Icon icon={Wifi} size={13} class={iconClassFor(scheme(), "default")} />
              {() =>
                props.probing
                  ? tr("Testing…")
                  : props.isDirty() || props.isNew
                    ? l("Save & Test", "保存并测试")
                    : l("Test", "测试")
              }
            </Button>
            <Button
              variant="outline"
              size="sm"
              testID="settings.models.discover"
              disabled={props.discovering || props.fieldsDisabled}
              onPress={props.onDiscover}
            >
              <Icon icon={RefreshCw} size={13} class={iconClassFor(scheme(), "default")} />
              {props.discovering ? l("Fetching…", "获取中…") : l("Fetch models", "发现模型")}
            </Button>
          </View>

          <View class="flex-row flex-wrap items-center gap-1.5">
            {() =>
              props.isDirty() ? (
                <Text
                  testID="settings.models.dirtyBadge"
                  style={{
                    fontSize: tokens.typography.micro,
                    fontWeight: "500",
                    color: palette().warningText,
                  }}
                >
                  {tr("Unsaved")}
                </Text>
              ) : null
            }
            {() =>
              props.isDirty() ? (
                <Button
                  variant="ghost"
                  size="sm"
                  testID="settings.models.discard"
                  disabled={props.saving}
                  onPress={props.onDiscard}
                >
                  {tr("Discard")}
                </Button>
              ) : props.onDoneEditing ? (
                <Button
                  variant="ghost"
                  size="sm"
                  testID="settings.models.hideConfigure"
                  onPress={props.onDoneEditing}
                >
                  {tr("Done")}
                </Button>
              ) : null
            }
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
              {tr("Save")}
            </Button>
          </View>
        </View>
      </View>
    </View>
  );
}
