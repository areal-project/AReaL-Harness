import { Text, View, colorScheme } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, RefreshCw, Settings2, Wifi } from "nsh-icon-lucide";
import { Button, Separator, Spinner } from "nsh-longbridge";
import type {
  WorkbenchProviderConfig,
  WorkbenchProviderStatus,
} from "../../../../client-ts/generated/host-protocol";
import { SettingsNotice, SettingsSearchInput } from "../../../components/settings-kit";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import type { EditableModel } from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { ModelRow } from "./ModelRow";
import {
  extractHost,
  isCustomCompatibleProvider,
  protocolLabel,
  providerBadgeIcon,
  providerMonogram,
} from "./ProviderConnectionEditor";

export type ProviderSemanticStatus = "ready" | "needs_key" | "error" | "off" | "checking";

export interface SemanticStatusInfo {
  kind: ProviderSemanticStatus;
  label: string;
  errorDetail?: string;
}

export function resolveProviderStatus(
  provider: WorkbenchProviderConfig,
  status: WorkbenchProviderStatus | null,
  opts: { probing?: boolean; saving?: boolean; locale?: SharedSettingsPageContext["locale"] } = {},
): SemanticStatusInfo {
  const zh = opts.locale?.() === "zh-CN";
  if (opts.probing || opts.saving) {
    return { kind: "checking", label: tr("Checking…") };
  }
  const credState = status?.credentialStates?.[provider.id];
  if (credState === "checking") {
    return { kind: "checking", label: tr("Checking…") };
  }
  if (provider.enabled === false) {
    return { kind: "off", label: zh ? "已停用" : "Off" };
  }
  const credError = status?.credentialErrors?.[provider.id];
  if (credError) {
    return {
      kind: "error",
      label: zh ? "错误" : "Error",
      errorDetail: statusText(credError),
    };
  }
  if (provider.connection?.authentication !== "none" && credState !== "available") {
    return { kind: "needs_key", label: zh ? "需配置密钥" : "Needs key" };
  }
  return { kind: "ready", label: zh ? "就绪" : "Ready" };
}

export function StatusIndicator(props: {
  kind: ProviderSemanticStatus;
  label: string;
  testID?: string;
}) {
  const scheme = () => colorScheme();
  const palette = () => surfacePalette(scheme());

  const dotColor = () => {
    switch (props.kind) {
      case "ready":
        return palette().successText;
      case "needs_key":
        return palette().warningText;
      case "error":
        return palette().dangerText;
      default:
        return null;
    }
  };

  const textColor = () => {
    switch (props.kind) {
      case "error":
        return palette().dangerText;
      case "needs_key":
        return palette().warningText;
      default:
        return palette().muted;
    }
  };

  return (
    <View testID={props.testID} class="flex-row items-center gap-1.5 shrink-0">
      {() =>
        props.kind === "checking" ? (
          <Spinner size="xs" />
        ) : dotColor() ? (
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: dotColor()!,
            }}
          />
        ) : null
      }
      <Text
        style={{
          fontSize: tokens.typography.micro,
          fontWeight: "500",
          color: textColor(),
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function ProviderCard(props: {
  provider: WorkbenchProviderConfig;
  statusInfo: SemanticStatusInfo;
  storedKey: boolean;
  divider?: boolean;
  expanded: boolean;
  showConnectionEditor: boolean;
  models: EditableModel[];
  totalModelsCount: number;
  enabledModelsCount: number;
  modelSearch: string;
  fieldsDisabled: boolean;
  probing: boolean;
  discovering: boolean;
  saving: boolean;
  isDirty: () => boolean;
  hasConflict: boolean;
  conflictModelId?: string;
  canClearDefault: boolean;
  writable: boolean;
  locked: boolean;
  editorError: () => string;
  probeStatus: () => string;
  locale: SharedSettingsPageContext["locale"];
  connectionEditor?: JSX.Element;
  onToggleExpand: () => void;
  onOpenConfigure: () => void;
  onDiscover: () => void;
  onProbe: () => void;
  onAddModel: () => void;
  onModelSearchChange: (val: string) => void;
  onToggleModel: (id: string) => void;
  onEditModel: (model: EditableModel) => void;
  onClearDefault: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const scheme = () => colorScheme();
  const palette = () => surfacePalette(scheme());
  const l = (en: string, zh: string) => (props.locale() === "zh-CN" ? zh : en);
  const host = () => extractHost(props.provider.baseUrl);
  const subtitle = () => {
    if (props.enabledModelsCount > 0) {
      return props.enabledModelsCount === 1
        ? l("1 model enabled", "已启用 1 个模型")
        : l(
            `${props.enabledModelsCount} models enabled`,
            `已启用 ${props.enabledModelsCount} 个模型`,
          );
    }
    return host() || protocolLabel(props.provider.protocol);
  };

  const authSummary = () => {
    if (props.provider.connection?.authentication === "none") return l("No auth", "无需认证");
    if (props.storedKey) return l("Key saved", "已存密钥");
    return l("API key", "API 密钥");
  };

  return (
    <View testID={`settings.models.providerCard.${props.provider.id}`}>
      {() =>
        props.divider ? (
          <Separator
            style={{
              height: hairlineTokens(scheme()).width,
              backgroundColor: hairlineTokens(scheme()).resting,
            }}
          />
        ) : null
      }

      {/* Collapsed / Header Row (~52pt) */}
      <Button
        variant="ghost"
        size="md"
        selected={props.expanded}
        testID={`settings.models.provider.${props.provider.id}`}
        accessibilityLabel={`${props.provider.name || props.provider.id}, ${props.statusInfo.label}`}
        onPress={props.onToggleExpand}
        class="w-full h-[52px] justify-between px-0"
      >
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <View
            testID={`settings.models.providerBadge.${props.provider.id}`}
            class={
              props.statusInfo.kind === "off"
                ? "w-7 h-7 rounded-md border border-border bg-muted items-center justify-center shrink-0 opacity-55"
                : "w-7 h-7 rounded-md border border-border bg-muted items-center justify-center shrink-0"
            }
          >
            {isCustomCompatibleProvider(props.provider) ? (
              <Text
                testID={`settings.models.providerMonogram.${props.provider.id}`}
                class="text-[11px] font-semibold text-foreground"
              >
                {providerMonogram(props.provider)}
              </Text>
            ) : (
              <Icon
                icon={providerBadgeIcon(props.provider)}
                size={15}
                class={iconClassFor(
                  scheme(),
                  props.statusInfo.kind === "off" ? "muted" : "default",
                )}
              />
            )}
          </View>
          <View class="flex-1 min-w-0 items-start gap-0.5">
            <Text
              style={{
                fontSize: tokens.typography.body,
                fontWeight: "500",
                color:
                  props.statusInfo.kind === "off" ? palette().muted : palette().text,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {props.provider.name || props.provider.id}
            </Text>
            <Text
              style={{
                fontSize: tokens.typography.micro,
                color: palette().muted,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {subtitle()}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-2.5 shrink-0">
          <StatusIndicator
            testID={`settings.models.status.${props.provider.id}`}
            kind={props.statusInfo.kind}
            label={props.statusInfo.label}
          />
          <Icon
            icon={props.expanded ? ChevronDown : ChevronRight}
            size={14}
            class={iconClassFor(scheme(), "muted")}
          />
        </View>
      </Button>

      {/* Expanded Body */}
      {() =>
        props.expanded ? (
          <View
            testID="settings.models.detailPane"
            class="gap-3 pb-4 pt-2"
          >
            {props.statusInfo.errorDetail ? (
              <SettingsNotice
                testID="settings.models.providerError"
                tone="error"
                compact
                message={props.statusInfo.errorDetail}
              />
            ) : null}

            {/* Progressive Disclosure: 1-line Connection Summary Strip when Ready & collapsed, or inline Connection Editor */}
            {props.showConnectionEditor ? (
              props.connectionEditor
            ) : (
              <View class="gap-2">
                <View
                  testID="settings.models.connectionSummary"
                  class="flex-row flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-muted"
                >
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: tokens.typography.micro,
                      color: palette().muted,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {[host(), protocolLabel(props.provider.protocol), authSummary()]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.configure"
                      onPress={props.onOpenConfigure}
                    >
                      <Icon icon={Settings2} size={13} class={iconClassFor(scheme(), "muted")} />
                      {l("Configure", "配置")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.discover"
                      disabled={props.discovering || props.fieldsDisabled}
                      onPress={props.onDiscover}
                    >
                      <Icon icon={RefreshCw} size={13} class={iconClassFor(scheme(), "muted")} />
                      {props.discovering ? l("Fetching…", "获取中…") : l("Fetch models", "发现模型")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      testID="settings.models.probe"
                      disabled={props.probing || props.fieldsDisabled || props.isDirty()}
                      onPress={props.onProbe}
                    >
                      <Icon icon={Wifi} size={13} class={iconClassFor(scheme(), "muted")} />
                      {props.probing ? tr("Testing…") : l("Test", "测试")}
                    </Button>
                  </View>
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

                {() =>
                  props.isDirty() ? (
                    <View class="flex-row items-center justify-end gap-2">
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
                      <Button
                        variant="ghost"
                        size="sm"
                        testID="settings.models.discard"
                        disabled={props.saving}
                        onPress={props.onDiscard}
                      >
                        {tr("Discard")}
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        testID="settings.models.saveProvider"
                        disabled={
                          !props.writable || props.locked || props.saving || props.hasConflict
                        }
                        onPress={props.onSave}
                      >
                        {tr("Save")}
                      </Button>
                    </View>
                  ) : null
                }
              </View>
            )}

            {/* Models List (Primary Focus) */}
            <View class={props.statusInfo.kind === "off" ? "gap-1.5 opacity-55" : "gap-1.5"}>
              <View class="flex-row items-center justify-between gap-2 pt-1">
                <Text class="text-xs font-semibold text-muted-foreground">
                  {l(
                    `Models (${props.enabledModelsCount}/${props.totalModelsCount} enabled)`,
                    `模型（已启用 ${props.enabledModelsCount}/${props.totalModelsCount}）`,
                  )}
                </Text>
                <Button
                  variant="outline"
                  size="sm"
                  testID="settings.models.addModel"
                  disabled={props.fieldsDisabled}
                  onPress={props.onAddModel}
                >
                  {l("Add model", "添加模型")}
                </Button>
              </View>

              {props.totalModelsCount > 8 ? (
                <SettingsSearchInput
                  testID="settings.models.modelSearch"
                  size="sm"
                  disabled={props.statusInfo.kind === "off"}
                  accessibilityLabel={l("Search model name or ID", "搜索模型名称或 ID")}
                  placeholder={l("Search model name or ID", "搜索模型名称或 ID")}
                  value={props.modelSearch}
                  onChange={(e) => props.onModelSearchChange(e.value)}
                />
              ) : null}

              {props.models.length === 0 ? (
                <Text class="text-xs py-2 text-muted-foreground">
                  {props.modelSearch
                    ? l("No matching models.", "无匹配模型。")
                    : tr("No models configured for this provider.")}
                </Text>
              ) : (
                <View>
                  {props.models.map((m, idx) => (
                    <ModelRow
                      model={m}
                      divider={idx > 0}
                      disabled={props.fieldsDisabled}
                      onToggle={() => props.onToggleModel(m.id)}
                      onEdit={() => props.onEditModel(m)}
                    />
                  ))}
                </View>
              )}
            </View>
          </View>
        ) : null
      }
    </View>
  );
}
