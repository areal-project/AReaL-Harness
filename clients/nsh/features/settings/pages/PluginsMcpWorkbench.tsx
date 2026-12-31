import { statusText, tr } from "../../../shared/i18n";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { openExternalUrl, validateHttpUrl } from "../../../shared/urls";
import { Icon } from "nsh-icon";
import {
  ArrowLeft,
  Check,
  FolderPlus,
  GitBranch,
  Package,
  Plug,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
} from "nsh-icon-lucide";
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
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Select,
  Separator,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import type {
  WorkbenchLocalMcpList,
  WorkbenchManagedPluginDetail,
  WorkbenchManagedPluginHooksResult,
  WorkbenchManagedPluginMcpResult,
  WorkbenchManagedPluginsResult,
} from "../../../../client-ts/generated/host-protocol";
import {
  InlinePathField,
  SettingsGroup,
  SettingsNotice,
  SettingsRow,
  SettingsSearchInput,
  SettingsSwitch,
  elevatedTabPillColors,
} from "../../../components/settings-kit";
import { iconClassFor } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import {
  PluginController,
  PluginFields,
  SettingsReader,
  SkillsController,
  blocked,
  connectionLabel,
  diagnosticLabel,
  pluginRows,
  activeServiceGeneration,
  type NativeSettingsProjectItem,
  type SettingsTarget,
} from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { cardActions, extensionName, selectedFill } from "./ExtensionCards";
import { McpServersSection, SkillsSection } from "./McpAndSkillsSections";

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

function statusBadgeVariant(
  label: string,
): "success" | "warning" | "destructive" | "secondary" | "info" {
  const lower = label.toLowerCase();
  if (lower.includes("connected") && !lower.includes("dis") && !lower.includes("partial")) return "success";
  if (lower.includes("failed") || lower.includes("problem")) return "destructive";
  if (lower.includes("connecting")) return "info";
  if (lower.includes("sign in") || lower.includes("partial") || lower.includes("not applied")) return "warning";
  return "secondary";
}

const COMPONENT_KIND_LABELS: Record<string, string> = {
  get skills() { return tr("Skills"); },
  get mcp() { return tr("MCP Servers"); },
  get tools() { return tr("Tools"); },
  get mcpServers() { return tr("MCP Servers"); },
  hooks: "Hooks",
  get agents() { return tr("Agents"); },
  get commands() { return tr("Commands"); },
  get apps() { return tr("Apps"); },
};

function formatComponentKinds(components: readonly string[] | undefined): string {
  if (!components || components.length === 0) return tr("None");
  return components
    .map((k) => (Object.hasOwn(COMPONENT_KIND_LABELS, k) ? COMPONENT_KIND_LABELS[k] : tr("Other")))
    .join(", ");
}

function blockedReason(code: string): string {
  const [reason, kind] = code.split(":");
  switch (reason) {
    case "host_protocol_too_old": return tr("Requires a newer app version");
    case "missing_sandbox_capability": return tr("Required sandbox features are unavailable");
    case "packageDependenciesUnsupported": return tr("Unsupported package dependencies");
    case "userConfigPositionUnsupported":
    case "userConfigUnsupported": return tr("Unsupported plugin settings");
    case "requiredKindMissing": return tr("Missing required component: {0}", formatComponentKinds([kind]));
    case "requiredKindUnsupported": return tr("Unsupported component: {0}", formatComponentKinds([kind]));
    default: return tr("Unsupported plugin requirements");
  }
}

function blockedSummary(codes: readonly string[]) {
  return [...new Set(codes.map(blockedReason))].join(" · ") || tr("Unsupported plugin requirements");
}

const PENDING_OPERATION_LABELS: Record<string, string> = {
  get pluginInstall() { return tr("plugin installation"); },
  get pluginUninstall() { return tr("plugin uninstall"); },
  get pluginConfigure() { return tr("plugin status update"); },
  get pluginResolve() { return tr("plugin inspection"); },
  get pluginSetup() { return tr("plugin setup"); },
  get pluginConnection() { return tr("MCP connection toggle"); },
  get pluginAuth() { return tr("plugin OAuth authorization"); },
  get pluginAuthCredential() { return tr("server credential update"); },
  get pluginComponentConfigure() { return tr("component toggle"); },
  get pluginUserConfigSave() { return tr("plugin configuration save"); },
  get pluginHooksConfigure() { return tr("plugin hooks update"); },
  get pluginArchiveImport() { return tr("plugin ZIP import"); },
  get mcpSave() { return tr("MCP server save"); },
  get mcpRemove() { return tr("MCP server removal"); },
  get marketplaceAdd() { return tr("local marketplace addition"); },
  get marketplaceAddGit() { return tr("Git marketplace addition"); },
  get marketplaceRemove() { return tr("marketplace removal"); },
  get marketplaceUpdate() { return tr("marketplace refresh"); },
  get marketplaceSyncDefault() { return tr("default marketplace sync"); },
  get skillSave() { return tr("skill creation"); },
  get skillToggle() { return tr("skill status toggle"); },
};

function formatPendingOperation(operation: string): string {
  return Object.hasOwn(PENDING_OPERATION_LABELS, operation)
    ? PENDING_OPERATION_LABELS[operation]
    : tr("settings operation");
}

function PluginDetailPanel(props: {
  controller: () => PluginController;
  plugin: () => WorkbenchManagedPluginDetail;
  catalogRevision: () => number;
  connections: () => WorkbenchManagedPluginMcpResult | null;
  hooks: () => WorkbenchManagedPluginHooksResult | null;
  canWrite: () => boolean;
  hasProject: () => boolean;
  onBack: () => void;
  onChanged: () => Promise<void>;
  externalOpener?: (target: string) => Promise<{ opened: boolean }>;
}) {
  const busy = signal(false);
  const errorText = signal("");
  const noticeText = signal("");
  const resolvedPreview = signal<WorkbenchManagedPluginDetail | null>(null);
  const confirmUninstallOpen = signal(false);
  const confirmClearConfigOpen = signal(false);

  // 动态用户配置表单（敏感字段仅存于本地临时 signal，卸载/保存后立即清空，绝不持久化或打印日志）
  let fieldsModel: PluginFields | null = null;
  let fieldsPluginSig = "";
  const fieldValues = signal<Record<string, string | number | boolean>>({});
  const secretValues = signal<Record<string, string>>({});
  const clearedKeys = signal<Record<string, boolean>>({});
  const missingConfigKeys = signal<string[]>([]);

  // MCP 凭据临时输入（严格绑定当前 pluginId + installedDigest + server + kind，任何切换立即清空作废）
  const authServerId = signal("");
  const authSecretKind = signal<"apiKey" | "clientSecret" | "privateKeyPem">("apiKey");
  const authSecretVal = signal("");
  const authSecretDirty = signal(false);

  // 插件 OAuth 授权确认弹窗与状态提示
  const confirmOAuthOpen = signal<{ server: string; url: string } | null>(null);
  let stagedOAuthOpen: { server: string; url: string } | null = null;
  const authStatusByServer = signal<Record<string, string>>({});

  const clearAuthCredentialInput = () => {
    authSecretVal.set("");
    authSecretDirty.set(false);
  };

  const clearTransientSecrets = () => {
    secretValues.set({});
    clearAuthCredentialInput();
    stagedOAuthOpen = null;
    confirmOAuthOpen.set(null);
  };

  cleanup(() => {
    clearTransientSecrets();
  });

  const ensureFieldsModel = (detail: WorkbenchManagedPluginDetail) => {
    const sig = `${detail.id}:${detail.revision}:${detail.installedDigest ?? ""}`;
    if (sig === fieldsPluginSig && fieldsModel) return fieldsModel;
    fieldsPluginSig = sig;
    fieldsModel = new PluginFields(detail);
    const initial: Record<string, string | number | boolean> = {};
    const fields = detail.userConfiguration?.fields ?? {};
    for (const [k, entry] of Object.entries(fields)) {
      if (!entry.definition.sensitive && entry.value !== undefined && entry.value !== null) {
        initial[k] = entry.value as string | number | boolean;
      }
    }
    queueMicrotask(() => {
      fieldValues.set(initial);
      secretValues.set({});
      clearedKeys.set({});
      missingConfigKeys.set([]);
      authServerId.set("");
      clearAuthCredentialInput();
      stagedOAuthOpen = null;
      confirmOAuthOpen.set(null);
      authStatusByServer.set({});
    });
    return fieldsModel;
  };

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    const ctrl = props.controller();
    if (busy() || ctrl.pending) return;
    busy.set(true);
    errorText.set("");
    noticeText.set("");
    try {
      await fn();
      noticeText.set(label);
      await props.onChanged();
    } catch (error) {
      errorText.set(errMsg(error));
    } finally {
      busy.set(false);
    }
  };

  const submitUserConfig = async (skipClearConfirm: boolean) => {
    const detail = props.plugin();
    const fm = ensureFieldsModel(detail);
    errorText.set("");
    noticeText.set("");
    try {
      const nonEmptySecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secretValues())) {
        if (v.length > 0) nonEmptySecrets[k] = v;
      }
      const built = fm.build(
        Object.keys(nonEmptySecrets).length > 0 ? nonEmptySecrets : undefined,
      );
      missingConfigKeys.set(built.missing);
      if (built.missing.length > 0) {
        errorText.set(tr("Missing required fields: {0}", built.missing.join(", ")));
        return;
      }
      if (!skipClearConfirm && built.request.clearKeys.length > 0) {
        confirmClearConfigOpen.set(true);
        return;
      }
      await runAction(tr("Plugin configuration saved."), async () => {
        await props.controller().manage(built.request);
        clearTransientSecrets();
        clearedKeys.set({});
      });
    } catch (error) {
      errorText.set(errMsg(error));
    }
  };

  return (
    <View testID="settings.plugins.detailPanel" style={{ gap: tokens.spacing.md }}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const detail = props.plugin();
        const fm = ensureFieldsModel(detail);
        const ctrl = props.controller();
        const locked = Boolean(ctrl.pending);
        const writable = props.canWrite();
        const isBlocked = blocked(detail);
        const blockReasons = isBlocked
          ? (detail.installedComponentSupport?.compatibility.reasonCodes ?? [])
          : [];
        const connEntry = props.connections()?.data.find((c) => c.pluginId === detail.id);
        const hookEntries = (props.hooks()?.data ?? []).filter((h) => h.pluginId === detail.id);
        const configFields = Object.entries(detail.userConfiguration?.fields ?? {});
        const disabledSkills = new Set(detail.componentChoices?.disabledSkills ?? []);
        const disabledMcp = new Set(detail.componentChoices?.disabledMcpServers ?? []);
        const installedSkills = detail.installedSkills ?? [];
        const mcpServers = connEntry?.servers ?? [];

        return (
          <View style={{ gap: tokens.spacing.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Button
                variant="ghost"
                size="xs"
                testID="settings.plugins.detail.back"
                onPress={() => {
                  clearTransientSecrets();
                  props.onBack();
                }}
              >
                <Icon icon={ArrowLeft} size={13} class={iconClassFor(scheme, "default")} />
                {tr("Back to Plugins")}
              </Button>
              <Badge variant={detail.installed ? (detail.enabled ? "success" : "secondary") : "outline"}>
                {detail.installed ? (detail.enabled ? tr("Installed · Enabled") : tr("Installed · Disabled")) : tr("Available")}
              </Badge>
            </View>

            {errorText() ? (
              <SettingsNotice testID="settings.plugins.detail.error" tone="error" message={errorText()} />
            ) : null}
            {noticeText() ? (
              <SettingsNotice
                testID="settings.plugins.detail.notice"
                tone="success"
                compact
                message={noticeText()}
              />
            ) : null}
            {isBlocked ? (
              <SettingsNotice
                testID="settings.plugins.detail.blocked"
                tone="error"
                title={tr("Compatibility Blocked")}
                message={blockedSummary(blockReasons)}
              />
            ) : null}

            {/* 头部概览与安装/启停/Setup */}
            <SettingsGroup
              title={extensionName(detail.displayName?.trim() || detail.name, detail.id)}
              subtitle={detail.description?.trim() || tr("No description")}
              action={
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {!detail.installed ? (
                    <Button
                      variant="default"
                      size="xs"
                      testID="settings.plugins.detail.resolveInstall"
                      disabled={!writable || locked || busy()}
                      onPress={() =>
                        void runAction(tr("Installation preview loaded."), async () => {
                          const preview = await ctrl.store(
                            { operation: "pluginResolve", id: detail.id },
                            props.catalogRevision(),
                          );
                          resolvedPreview.set(preview);
                        })
                      }
                    >
                      {tr("Review & Install")}
                    </Button>
                  ) : (
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      {props.hasProject() ? (
                        <Button
                          variant="outline"
                          size="xs"
                          testID="settings.plugins.detail.setup"
                          disabled={!writable || locked || busy()}
                          onPress={() =>
                            void runAction(tr("Plugin setup started."), async () => {
                              const res = await ctrl.manage({
                                operation: "pluginSetup",
                                id: detail.id,
                                expectedRevision: detail.revision,
                                expectedDigest: detail.installedDigest ?? detail.sourceDigest,
                              });
                              noticeText.set(tr("Setup thread started."));
                            })
                          }
                        >
                          {tr("Run Setup")}
                        </Button>
                      ) : null}
                      <Button
                        variant="destructive"
                        size="xs"
                        testID="settings.plugins.detail.uninstall"
                        disabled={!writable || locked || busy()}
                        onPress={() => confirmUninstallOpen.set(true)}
                      >
                        {tr("Uninstall")}
                      </Button>
                    </View>
                  )}
                </View>
              }
            >
              <View>
                <SettingsRow
                  title={tr("Package Metadata")}
                  description={tr("ID: {0} · Version: {1} · Components: {2}", detail.id, detail.installedVersion ?? detail.version ?? tr("latest"), formatComponentKinds(detail.components))}
                />
                {detail.installed ? (
                  <SettingsRow
                    divider
                    testID="settings.plugins.detail.enableRow"
                    title={tr("Enable Plugin")}
                    description={tr("Toggle plugin availability for this scope.")}
                    control={
                      <SettingsSwitch
                        testID="settings.plugins.detail.enableSwitch"
                        size="sm"
                        checked={detail.enabled}
                        disabled={!writable || locked || busy() || isBlocked}
                        onChange={(e) =>
                          void runAction(
                            e.checked ? tr("Plugin enabled.") : tr("Plugin disabled."),
                            () =>
                              ctrl.store(
                                {
                                  operation: "pluginConfigure",
                                  id: detail.id,
                                  enabled: e.checked,
                                  scope: props.hasProject() ? "project" : "user",
                                },
                                detail.revision,
                              ),
                          )
                        }
                      />
                    }
                  />
                ) : null}
              </View>
            </SettingsGroup>

            {/* 安装前 pluginResolve 审阅卡片 */}
            {resolvedPreview() ? (
              <SettingsNotice
                testID="settings.plugins.detail.resolveCard"
                tone="info"
                title={tr("Confirm Plugin Installation")}
                message={tr("Source: {0} · Digest: {1} · Components: {2}", resolvedPreview()!.source, resolvedPreview()!.admissionDigest ?? resolvedPreview()!.sourceDigest, formatComponentKinds(resolvedPreview()!.components))}
                action={
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Button
                      variant="ghost"
                      size="xs"
                      onPress={() => resolvedPreview.set(null)}
                    >
                      {tr("Cancel")}
                    </Button>
                    <Button
                      variant="default"
                      size="xs"
                      testID="settings.plugins.detail.confirmInstall"
                      disabled={busy() || locked}
                      onPress={() => {
                        const target = resolvedPreview()!;
                        resolvedPreview.set(null);
                        void runAction(tr("Plugin installed."), () => ctrl.install(target));
                      }}
                    >
                      {tr("Install Plugin")}
                    </Button>
                  </View>
                }
              />
            ) : null}

            {/* 组件级 Skill / MCP 独立开关 */}
            {detail.installed && (installedSkills.length > 0 || mcpServers.length > 0) ? (
              <SettingsGroup
                title={tr("Components")}
                subtitle={tr("Enable or disable individual skills and MCP servers provided by this plugin.")}
              >
                <View>
                  {installedSkills.map((sk, idx) => {
                    const enabled = !disabledSkills.has(sk.id);
                    return (
                      <SettingsRow
                        testID={`settings.plugins.component.skill.${sk.id}`}
                        divider={idx > 0}
                        title={sk.name || sk.id}
                        description={tr("Skill · {0}", sk.description || sk.id)}
                        control={
                          <SettingsSwitch
                            testID={`settings.plugins.component.skillSwitch.${sk.id}`}
                            size="sm"
                            checked={enabled}
                            disabled={!writable || locked || busy() || !props.hasProject() || !detail.installedDigest}
                            onChange={(e) =>
                              void runAction(`Skill ${sk.name} updated.`, () =>
                                ctrl.manage({
                                  operation: "pluginComponentConfigure",
                                  id: detail.id,
                                  component: { kind: "skill", id: sk.id },
                                  enabled: e.checked,
                                  expectedRevision: detail.revision,
                                  expectedDigest: detail.installedDigest!,
                                }),
                              )
                            }
                          />
                        }
                      />
                    );
                  })}
                  {mcpServers.map((srv, idx) => {
                    const enabled = !disabledMcp.has(srv.serverId);
                    return (
                      <SettingsRow
                        testID={`settings.plugins.component.mcp.${srv.serverId}`}
                        divider={idx > 0 || installedSkills.length > 0}
                        title={srv.serverId}
                        description={tr("MCP Server · {0}", srv.config.transport === "stdio" ? tr("Standard I/O") : tr("Streamable HTTP"))}
                        control={
                          <SettingsSwitch
                            testID={`settings.plugins.component.mcpSwitch.${srv.serverId}`}
                            size="sm"
                            checked={enabled}
                            disabled={!writable || locked || busy() || !props.hasProject() || !detail.installedDigest}
                            onChange={(e) =>
                              void runAction(tr("MCP server {0} updated.", srv.serverId), () =>
                                ctrl.manage({
                                  operation: "pluginComponentConfigure",
                                  id: detail.id,
                                  component: { kind: "mcpServer", id: srv.serverId },
                                  enabled: e.checked,
                                  expectedRevision: detail.revision,
                                  expectedDigest: detail.installedDigest!,
                                }),
                              )
                            }
                          />
                        }
                      />
                    );
                  })}
                </View>
              </SettingsGroup>
            ) : null}

            {/* 动态 User Configuration 表单 */}
            {detail.installed && configFields.length > 0 ? (
              <SettingsGroup
                title={tr("Configuration")}
                subtitle={tr("Configure plugin settings. Sensitive values are sent directly to Host and never stored locally.")}
                action={
                  <Button
                    variant="default"
                    size="xs"
                    testID="settings.plugins.config.save"
                    disabled={!writable || locked || busy() || !props.hasProject()}
                    onPress={() => void submitUserConfig(false)}
                  >
                    {tr("Save Configuration")}
                  </Button>
                }
              >
                <View style={{ gap: tokens.spacing.xs, padding: tokens.spacing.xs }}>
                  {missingConfigKeys().length > 0 ? (
                    <SettingsNotice
                      testID="settings.plugins.config.missing"
                      tone="warning"
                      compact
                      message={tr("Required fields missing: {0}", missingConfigKeys().join(", "))}
                    />
                  ) : null}

                  {configFields.map(([key, entry], idx) => {
                    const def = entry.definition;
                    const isCleared = Boolean(clearedKeys()[key]);
                    const isSensitive = def.sensitive === true;
                    const curVal = fieldValues()[key];

                    return (
                      <SettingsRow
                        testID={`settings.plugins.config.field.${key}`}
                        divider={idx > 0}
                        title={`${def.title || key}${def.required ? " *" : ""}`}
                        description={def.description || (isSensitive ? tr("Sensitive credential") : def.type)}
                        detail={
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {isSensitive ? (
                              <View style={{ flex: 1 }}>
                                <Input
                                  testID={`settings.plugins.config.secret.${key}`}
                                  size="sm"
                                  masked={true}
                                  disabled={!writable || locked || isCleared}
                                  placeholder={
                                    entry.configured
                                      ? tr("Configured (enter new secret to replace)")
                                      : tr("Enter secret value…")
                                  }
                                  value={secretValues()[key] ?? ""}
                                  onChange={(e) =>
                                    secretValues.set({ ...secretValues(), [key]: e.value })
                                  }
                                />
                              </View>
                            ) : def.type === "boolean" ? (
                              <SettingsSwitch
                                testID={`settings.plugins.config.bool.${key}`}
                                size="sm"
                                checked={Boolean(curVal)}
                                disabled={!writable || locked || isCleared}
                                onChange={(e) => {
                                  fm.set(key, e.checked);
                                  fieldValues.set({ ...fieldValues(), [key]: e.checked });
                                }}
                              />
                            ) : (
                              <View style={{ flex: 1 }}>
                                <Input
                                  testID={`settings.plugins.config.input.${key}`}
                                  size="sm"
                                  disabled={!writable || locked || isCleared}
                                  placeholder={def.type === "number" ? "0" : tr("Enter value…")}
                                  value={curVal !== undefined ? String(curVal) : ""}
                                  onChange={(e) => {
                                    const nextVal =
                                      def.type === "number" ? Number(e.value) : e.value;
                                    fieldValues.set({ ...fieldValues(), [key]: nextVal });
                                    if (def.type !== "number" || Number.isFinite(nextVal)) {
                                      try {
                                        fm.set(key, nextVal);
                                      } catch {
                                        // 留待保存时显式展示校验错误
                                      }
                                    }
                                  }}
                                />
                              </View>
                            )}
                            <Button
                              variant={isCleared ? "secondary" : "ghost"}
                              size="xs"
                              testID={`settings.plugins.config.clear.${key}`}
                              disabled={!writable || locked}
                              onPress={() => {
                                const nextClear = !isCleared;
                                fm.clear(key, nextClear);
                                clearedKeys.set({ ...clearedKeys(), [key]: nextClear });
                                if (nextClear && isSensitive) {
                                  const nextSecrets = { ...secretValues() };
                                  delete nextSecrets[key];
                                  secretValues.set(nextSecrets);
                                }
                              }}
                            >
                              {isCleared ? tr("Undo clear") : tr("Clear")}
                            </Button>
                          </View>
                        }
                      />
                    );
                  })}
                </View>
              </SettingsGroup>
            ) : null}

            {/* Plugin MCP 18 态连接与 OAuth / 凭据面板 */}
            {detail.installed && connEntry ? (
              <SettingsGroup
                title={tr("MCP Connection & Auth")}
                subtitle={tr("Overall status: {0}", statusText(connectionLabel(connEntry.state)))}
                action={
                  <Badge variant={statusBadgeVariant(connectionLabel(connEntry.state))}>
                    {statusText(connectionLabel(connEntry.state))}
                  </Badge>
                }
              >
                <View style={{ gap: tokens.spacing.xs, padding: tokens.spacing.xs }}>
                  {connEntry.diagnostics.length > 0 ? (
                    <SettingsNotice
                      testID="settings.plugins.connection.diagnostics"
                      tone="warning"
                      compact
                      message={connEntry.diagnostics.map(diagnosticLabel).join(" · ")}
                    />
                  ) : null}

                  {connEntry.servers.map((srv, idx) => {
                    const label = connectionLabel(srv.state);
                    const connected = srv.state === "connected";
                    return (
                      <SettingsRow
                        testID={`settings.plugins.connection.server.${srv.serverId}`}
                        divider={idx > 0}
                        title={srv.serverId}
                        description={
                          srv.config.transport === "stdio"
                            ? tr("Standard input/output")
                            : tr("Streamable HTTP")
                        }
                        control={
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                            <Badge variant={statusBadgeVariant(label)}>{statusText(label)}</Badge>
                            <Button
                              variant="outline"
                              size="xs"
                              testID={`settings.plugins.connection.toggle.${srv.serverId}`}
                              disabled={!writable || locked || busy() || !props.hasProject() || !detail.installedDigest}
                              onPress={() =>
                                void runAction(
                                  connected ? tr("Disconnected.") : tr("Connected."),
                                  () =>
                                    ctrl.manage({
                                      operation: "pluginConnection",
                                      id: detail.id,
                                      connect: !connected,
                                      expectedDigest: detail.installedDigest!,
                                    }),
                                )
                              }
                            >
                              <Icon icon={Plug} size={11} class={iconClassFor(scheme, "default")} />
                              {connected ? tr("Disconnect") : tr("Connect")}
                            </Button>
                            {srv.state === "authRequired" || authStatusByServer()[srv.serverId] === "pending" ? (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                <Button
                                  variant="default"
                                  size="xs"
                                  testID={`settings.plugins.auth.start.${srv.serverId}`}
                                  disabled={!writable || locked || busy() || !props.hasProject()}
                                  onPress={() => {
                                    void (async () => {
                                      if (busy() || ctrl.pending) return;
                                      busy.set(true);
                                      errorText.set("");
                                      noticeText.set("");
                                      try {
                                        const res = await ctrl.manage({
                                          operation: "pluginAuth",
                                          authOperation: "start",
                                          id: detail.id,
                                          server: srv.serverId,
                                        });
                                        if (res?.status === "pending" && typeof res.authorizationUrl === "string") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "pending" });
                                          stagedOAuthOpen = { server: srv.serverId, url: res.authorizationUrl };
                                          confirmOAuthOpen.set(stagedOAuthOpen);
                                          noticeText.set(tr("Authorization link ready. Confirm to open in browser."));
                                        } else if (res?.status === "ready") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "ready" });
                                          noticeText.set(tr("Plugin authorization is already ready."));
                                          await props.onChanged();
                                        } else if (res?.status === "cancelled") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "cancelled" });
                                          noticeText.set(tr("Plugin authorization was cancelled."));
                                        } else {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "failed" });
                                          const detailErr =
                                            res && typeof res === "object" && "error" in res && typeof res.error === "string" && res.error.trim()
                                              ? res.error.trim()
                                              : tr("Plugin authorization failed.");
                                          errorText.set(detailErr);
                                        }
                                      } catch (error) {
                                        errorText.set(errMsg(error));
                                      } finally {
                                        busy.set(false);
                                      }
                                    })();
                                  }}
                                >
                                  {tr("Sign in (OAuth)")}
                                </Button>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  testID={`settings.plugins.auth.status.${srv.serverId}`}
                                  disabled={busy() || !props.hasProject()}
                                  onPress={() => {
                                    void (async () => {
                                      if (busy()) return;
                                      busy.set(true);
                                      errorText.set("");
                                      noticeText.set("");
                                      try {
                                        const res = await ctrl.manage({
                                          operation: "pluginAuth",
                                          authOperation: "status",
                                          id: detail.id,
                                          server: srv.serverId,
                                        });
                                        if (!res) {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "none" });
                                          noticeText.set(tr("No active authorization session for {0}.", srv.serverId));
                                        } else if (res.status === "ready") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "ready" });
                                          noticeText.set(tr("Authorization ready for {0}.", srv.serverId));
                                          await props.onChanged();
                                        } else if (res.status === "pending") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "pending" });
                                          stagedOAuthOpen = { server: srv.serverId, url: res.authorizationUrl };
                                          confirmOAuthOpen.set(stagedOAuthOpen);
                                          noticeText.set(tr("Authorization pending for {0}.", srv.serverId));
                                        } else if (res.status === "cancelled") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "cancelled" });
                                          noticeText.set(tr("Authorization cancelled for {0}.", srv.serverId));
                                        } else {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "failed" });
                                          errorText.set(tr("Authorization failed for {0}.", srv.serverId));
                                        }
                                      } catch (error) {
                                        errorText.set(errMsg(error));
                                      } finally {
                                        busy.set(false);
                                      }
                                    })();
                                  }}
                                >
                                  {tr("Status")}
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  testID={`settings.plugins.auth.cancel.${srv.serverId}`}
                                  disabled={!writable || locked || busy() || !props.hasProject()}
                                  onPress={() => {
                                    void (async () => {
                                      if (busy() || ctrl.pending) return;
                                      busy.set(true);
                                      errorText.set("");
                                      noticeText.set("");
                                      try {
                                        const res = await ctrl.manage({
                                          operation: "pluginAuth",
                                          authOperation: "cancel",
                                          id: detail.id,
                                          server: srv.serverId,
                                        });
                                        stagedOAuthOpen = null;
                                        confirmOAuthOpen.set(null);
                                        if (res?.status === "failed") {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "failed" });
                                          errorText.set(tr("Failed to cancel authorization for {0}.", srv.serverId));
                                        } else {
                                          authStatusByServer.set({ ...authStatusByServer(), [srv.serverId]: "cancelled" });
                                          noticeText.set(tr("Authorization cancelled for {0}.", srv.serverId));
                                          await props.onChanged();
                                        }
                                      } catch (error) {
                                        errorText.set(errMsg(error));
                                      } finally {
                                        busy.set(false);
                                      }
                                    })();
                                  }}
                                >
                                  {tr("Cancel")}
                                </Button>
                              </View>
                            ) : null}
                          </View>
                        }
                      />
                    );
                  })}

                  {/* 临时凭据配置表单 */}
                  {connEntry.servers.length > 0 && props.hasProject() && detail.installedDigest ? (
                    <View
                      style={{
                        gap: 6,
                        paddingTop: 6,
                        borderTopWidth: 1,
                        borderColor: palette.border,
                      }}
                    >
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Server Credential (transient, sent directly to Host)")}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        <Select
                          testID="settings.plugins.auth.serverSelect"
                          size="sm"
                          value={authServerId() || connEntry.servers[0]?.serverId || null}
                          items={connEntry.servers.map((s) => ({
                            value: s.serverId,
                            title: s.serverId,
                          }))}
                          onChange={(e) => {
                            if (e.value && e.value !== (authServerId() || connEntry.servers[0]?.serverId)) {
                              authServerId.set(e.value);
                              clearAuthCredentialInput();
                            }
                          }}
                        />
                        <Select
                          testID="settings.plugins.auth.credKind"
                          size="sm"
                          value={authSecretKind()}
                          items={[
                            { value: "apiKey", title: "API Key" },
                            { value: "clientSecret", title: tr("Client Secret") },
                            { value: "privateKeyPem", title: tr("Private Key PEM") },
                          ]}
                          onChange={(e) => {
                            if (
                              (e.value === "apiKey" ||
                                e.value === "clientSecret" ||
                                e.value === "privateKeyPem") &&
                              e.value !== authSecretKind()
                            ) {
                              authSecretKind.set(e.value);
                              clearAuthCredentialInput();
                            }
                          }}
                        />
                        <View style={{ flex: 1, minWidth: 140 }}>
                          <Input
                            testID="settings.plugins.auth.credValue"
                            size="sm"
                            masked={true}
                            placeholder={tr("Secret value")}
                            value={authSecretVal()}
                            onChange={(e) => {
                              authSecretVal.set(e.value);
                              authSecretDirty.set(e.value.trim().length > 0);
                            }}
                          />
                        </View>
                        <Button
                          variant="outline"
                          size="sm"
                          testID="settings.plugins.auth.credSave"
                          disabled={
                            !writable ||
                            locked ||
                            busy() ||
                            !authSecretDirty() ||
                            !authSecretVal().trim()
                          }
                          onPress={() => {
                            const srvId = authServerId() || connEntry.servers[0]?.serverId;
                            if (!srvId || !detail.installedDigest || !authSecretDirty()) return;
                            const kind = authSecretKind();
                            const val = authSecretVal();
                            void runAction(tr("Credential submitted."), async () => {
                              await ctrl.manage({
                                operation: "pluginAuthCredential",
                                id: detail.id,
                                server: srvId,
                                expectedDigest: detail.installedDigest!,
                                configuration: {},
                                credentials: { [kind]: val },
                              });
                              clearAuthCredentialInput();
                            });
                          }}
                        >
                          {tr("Save Credential")}
                        </Button>
                      </View>
                    </View>
                  ) : null}

                  <AlertDialog
                    open={confirmOAuthOpen() !== null}
                    onOpenChange={(ev) => {
                      // NSH AlertDialog 在触发 AlertDialogAction.onPress 前先回调 onOpenChange(false)，此处仅关闭弹窗，保留 stagedOAuthOpen 给 Action/Cancel 消费或清空。
                      if (!ev.open) {
                        confirmOAuthOpen.set(null);
                      }
                    }}
                  >
                    <AlertDialogContent testID="settings.plugins.auth.openUrlDialog">
                      <AlertDialogHeader>
                        <AlertDialogTitle>{tr("Open plugin sign-in page?")}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {tr("Open authorization URL for {0} in your browser: {1}", confirmOAuthOpen()?.server ?? tr("server"), confirmOAuthOpen()?.url ?? "")}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel
                          testID="settings.plugins.auth.openUrlCancel"
                          onPress={() => {
                            stagedOAuthOpen = null;
                            confirmOAuthOpen.set(null);
                          }}
                        >
                          {tr("Cancel")}
                        </AlertDialogCancel>
                        <AlertDialogAction
                          testID="settings.plugins.auth.openUrlConfirm"
                          onPress={() => {
                            const entry = confirmOAuthOpen() ?? stagedOAuthOpen;
                            stagedOAuthOpen = null;
                            confirmOAuthOpen.set(null);
                            if (!entry) return;
                            const checked = validateHttpUrl(entry.url);
                            if (!checked.ok) {
                              errorText.set(checked.reason);
                              return;
                            }
                            void openExternalUrl(checked.url, props.externalOpener).then((opened) => {
                              if (opened) {
                                noticeText.set(tr("Opened sign-in page for {0} in your browser.", entry.server));
                              } else {
                                errorText.set(tr("Failed to open sign-in page for {0}.", entry.server));
                              }
                            });
                          }}
                        >
                          {tr("Open in Browser")}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </View>
              </SettingsGroup>
            ) : null}

            {/* Plugin Hooks 审阅与启停 */}
            {detail.installed && hookEntries.length > 0 ? (
              <SettingsGroup
                title={tr("Plugin Hooks")}
                subtitle={tr("Review and control lifecycle hooks declared by this plugin.")}
              >
                <View>
                  {hookEntries.map((h, idx) => {
                    const hookTitle =
                      typeof h.displayName === "string" && h.displayName.trim()
                        ? h.displayName
                        : h.pluginId;
                    const hookTrusted =
                      typeof h.trusted === "boolean"
                        ? h.trusted
                        : h.definitions.every((d) => d.trusted);
                    const hookEnabled =
                      typeof h.enabled === "boolean"
                        ? h.enabled
                        : h.definitions.some((d) => d.trusted);
                    return (
                      <SettingsRow
                        testID={`settings.plugins.hook.${h.pluginId}`}
                        divider={idx > 0}
                        title={hookTitle}
                        description={tr("Status: {0} · Trust: {1} · {2} hook(s)", hookEnabled ? tr("Active") : tr("Disabled"), hookTrusted ? tr("Trusted") : tr("Review required"), h.definitions.length)}
                        control={
                          <SettingsSwitch
                            testID={`settings.plugins.hookSwitch.${h.pluginId}`}
                            size="sm"
                            checked={hookEnabled}
                            disabled={!writable || locked || busy() || !props.hasProject() || !detail.installedDigest}
                            onChange={(e) =>
                              void runAction(tr("Plugin hooks updated."), () =>
                                ctrl.manage({
                                  operation: "pluginHooksConfigure",
                                  id: detail.id,
                                  expectedDigest: detail.installedDigest!,
                                  definitionDigest: h.definitionDigest,
                                  trusted: true,
                                  enabled: e.checked,
                                }),
                              )
                            }
                          />
                        }
                      />
                    );
                  })}
                </View>
              </SettingsGroup>
            ) : null}

            <AlertDialog
              open={confirmUninstallOpen()}
              onOpenChange={(ev) => {
                if (!ev.open) confirmUninstallOpen.set(false);
              }}
            >
              <AlertDialogContent testID="settings.plugins.uninstallDialog">
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("Uninstall Plugin?")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr("Uninstall \"{0}\" and remove its managed components?", detail.displayName || detail.name)}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel onPress={() => confirmUninstallOpen.set(false)}>
                    {tr("Cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    testID="settings.plugins.uninstallConfirm"
                    onPress={() => {
                      confirmUninstallOpen.set(false);
                      void runAction(tr("Plugin uninstalled."), async () => {
                        await ctrl.store(
                          { operation: "pluginUninstall", id: detail.id },
                          props.catalogRevision(),
                        );
                        props.onBack();
                      });
                    }}
                  >
                    {tr("Uninstall")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>

            <AlertDialog
              open={confirmClearConfigOpen()}
              onOpenChange={(ev) => {
                if (!ev.open) confirmClearConfigOpen.set(false);
              }}
            >
              <AlertDialogContent testID="settings.plugins.clearConfigDialog">
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("Clear Selected Configuration Fields?")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr("Cleared values and secrets will be removed from Host storage.")}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel onPress={() => confirmClearConfigOpen.set(false)}>
                    {tr("Cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    testID="settings.plugins.clearConfigConfirm"
                    onPress={() => {
                      confirmClearConfigOpen.set(false);
                      void submitUserConfig(true);
                    }}
                  >
                    {tr("Confirm & Save")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </View>
        );
      }}
    </View>
  );
}

function AddMarketplaceDialog(props: {
  open: () => boolean;
  saving: () => boolean;
  onPickFolder?: () => Promise<string | null>;
  onAddLocal: (root: string) => Promise<void>;
  onAddGit: (url: string, refName?: string, sparsePaths?: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const kind = signal<"local" | "git">("local");
  const localPath = signal("");
  const gitUrl = signal("");
  const refName = signal("");
  const sparseDraft = signal("");
  const formError = signal("");

  const handleSubmit = async () => {
    formError.set("");
    try {
      if (kind() === "local") {
        await props.onAddLocal(localPath().trim());
        localPath.set("");
      } else {
        const sparse = sparseDraft()
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        await props.onAddGit(
          gitUrl().trim(),
          refName().trim() || undefined,
          sparse.length > 0 ? sparse : undefined,
        );
        gitUrl.set("");
        refName.set("");
        sparseDraft.set("");
      }
    } catch (error) {
      formError.set(errMsg(error));
    }
  };

  return (
    <View>
      {() => {
        if (!props.open()) return null;
        const palette = surfacePalette(colorScheme());
        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) props.onClose();
            }}
          >
            <DialogContent testID="settings.marketplaces.addDialog">
              <DialogHeader>
                <DialogTitle>{tr("Add Marketplace Source")}</DialogTitle>
                <DialogDescription>
                  {tr("Register a local marketplace folder or a Git repository source.")}
                </DialogDescription>
              </DialogHeader>

              <View style={{ gap: tokens.spacing.sm }}>
                {formError() ? (
                  <SettingsNotice
                    testID="settings.marketplaces.add.error"
                    tone="error"
                    compact
                    message={formError()}
                  />
                ) : null}

                <ToggleGroup
                  testID="settings.marketplaces.add.kind"
                  variant="outline"
                  size="xs"
                  value={[kind()]}
                  onChange={(e) => {
                    const v = e.value?.[0];
                    if (v === "local" || v === "git") kind.set(v);
                  }}
                >
                  <ToggleGroupItem value="local" testID="settings.marketplaces.add.local">
                    {tr("Local Folder")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="git" testID="settings.marketplaces.add.git">
                    {tr("Git Repository")}
                  </ToggleGroupItem>
                </ToggleGroup>

                {kind() === "local" ? (
                  <InlinePathField
                    testID="settings.marketplaces.add.localPath"
                    value={localPath()}
                    placeholder="/absolute/path/to/marketplace"
                    onChange={(v) => localPath.set(v)}
                    onPickFolder={() => {
                      if (!props.onPickFolder) return;
                      void props.onPickFolder().then((picked) => {
                        if (picked) localPath.set(picked);
                      });
                    }}
                  />
                ) : (
                  <View style={{ gap: tokens.spacing.xs }}>
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Git URL")}
                      </Text>
                      <Input
                        testID="settings.marketplaces.add.gitUrl"
                        size="sm"
                        placeholder="https://github.com/org/areal-plugins.git"
                        value={gitUrl()}
                        onChange={(e) => gitUrl.set(e.value)}
                      />
                    </View>
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Branch / Tag / Ref (optional)")}
                      </Text>
                      <Input
                        testID="settings.marketplaces.add.refName"
                        size="sm"
                        placeholder="main"
                        value={refName()}
                        onChange={(e) => refName.set(e.value)}
                      />
                    </View>
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Sparse Relative Paths (optional, comma-separated)")}
                      </Text>
                      <Input
                        testID="settings.marketplaces.add.sparsePaths"
                        size="sm"
                        placeholder="plugins/core, plugins/review"
                        value={sparseDraft()}
                        onChange={(e) => sparseDraft.set(e.value)}
                      />
                    </View>
                  </View>
                )}
              </View>

              <DialogFooter>
                <Button variant="ghost" size="sm" onPress={props.onClose}>
                  {tr("Cancel")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="settings.marketplaces.add.submit"
                  disabled={props.saving()}
                  onPress={() => void handleSubmit()}
                >
                  {props.saving() ? tr("Adding…") : tr("Add Source")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

export function PluginsMcpPage(props: {
  ctx: SharedSettingsPageContext;
  projects: () => readonly NativeSettingsProjectItem[];
  activeTarget?: () => { projectId: string; threadId: string } | null | undefined;
  initialSegment?: "plugins" | "mcp" | "skills" | "marketplaces";
  initialPluginId?: string;
  initialMcpEditorOpen?: boolean;
  initialSkillId?: string;
}) {
  const selectedProjectId = signal(
    props.activeTarget?.()?.projectId ?? props.projects()[0]?.projectId ?? "",
  );
  const activeSegment = signal<"plugins" | "mcp" | "skills" | "marketplaces">(
    props.initialSegment ?? "plugins",
  );
  const marketView = signal<"managed" | "public" | "personal">("managed");
  const pluginQuery = signal("");
  const openPluginId = signal<string | null>(props.initialPluginId ?? null);
  const addMarketOpen = signal(false);
  const removeMarketTarget = signal<string | null>(null);
  let stagedRemoveMarket: string | null = null;
  const busy = signal(false);
  const errorText = signal("");
  const noticeText = signal("");

  const resolveProject = (): NativeSettingsProjectItem | undefined => {
    const id = selectedProjectId();
    return props.projects().find((p) => p.projectId === id) ?? props.projects()[0];
  };

  const resolveTarget = (): SettingsTarget => {
    const proj = resolveProject();
    const sourceId = props.ctx.sourceId?.() ?? proj?.alias?.sourceId ?? "local";
    return {
      sourceId,
      ...(proj?.projectId ? { projectId: props.ctx.nativeDesktop?.() ? proj.projectId : proj.alias?.projectId ?? proj.projectId } : {}),
    };
  };

  const liveGeneration = () => activeServiceGeneration(resolveProject());
  let pluginCtrl = new PluginController(props.ctx.host, resolveTarget(), liveGeneration());
  // 复用 SkillsSection 发起的读取。切换项目或卸载后，旧请求的错误不可回到当前页签。
  const skillReaders = {
    user: new SettingsReader<void>(),
    project: new SettingsReader<void>(),
    managed: new SettingsReader<void>(),
  };
  function resetSkillReads() {
    for (const reader of Object.values(skillReaders)) reader.invalidate();
  }
  function createSkillsController(target: SettingsTarget) {
    resetSkillReads();
    const controller = new SkillsController(props.ctx.host, target, (scope, read) => {
      if (disposed || controller !== skillsCtrl) return;
      void skillReaders[scope].load(async () => { await read; }).then(() => {
        if (!disposed && controller === skillsCtrl) bump();
      });
      bump();
    });
    return controller;
  }
  let skillsCtrl = createSkillsController(resolveTarget());
  const catalogReader = new SettingsReader<WorkbenchManagedPluginsResult & { userOnly: boolean }>();
  const directReader = new SettingsReader<WorkbenchLocalMcpList>();
  const connectionsReader = new SettingsReader<WorkbenchManagedPluginMcpResult>();
  const hooksReader = new SettingsReader<WorkbenchManagedPluginHooksResult>();
  const tick = signal(0);
  const bump = () => tick.update(value => value + 1);

  let disposed = false;
  let unsubPlugin = pluginCtrl.subscribe(() => {
    if (!disposed) bump();
  });
  let unsubSkills = skillsCtrl.subscribe(() => {
    if (!disposed) bump();
  });

  cleanup(() => {
    disposed = true;
    resetSkillReads();
    catalogReader.invalidate();
    directReader.invalidate();
    connectionsReader.invalidate();
    hooksReader.invalidate();
    unsubPlugin();
    unsubSkills();
  });

  const rebindControllers = () => {
    const nextTarget = resolveTarget();
    if (
      nextTarget.sourceId !== pluginCtrl.target.sourceId ||
      nextTarget.projectId !== pluginCtrl.target.projectId ||
      liveGeneration() !== pluginCtrl.serviceGeneration
    ) {
      unsubPlugin();
      unsubSkills();
      pluginCtrl = new PluginController(props.ctx.host, nextTarget, liveGeneration());
      skillsCtrl = createSkillsController(nextTarget);
      unsubPlugin = pluginCtrl.subscribe(() => {
        if (!disposed) bump();
      });
      unsubSkills = skillsCtrl.subscribe(() => {
        if (!disposed) bump();
      });
    }
  };

  let refreshSkills: (() => void) | undefined;
  const openPlugin = (id: string) => {
    openPluginId.set(id);
    activeSegment.set("plugins");
  };

  const loadAll = async () => {
    if (disposed) return;
    rebindControllers();
    errorText.set("");
    const tasks: Array<Promise<unknown>> = [
      catalogReader.load(() => {
        if (!props.ctx.host.workbenchRead) throw Error("UNAVAILABLE");
        return pluginCtrl.catalogView();
      }),
    ];
    if (props.ctx.host.workbenchRead) tasks.push(directReader.load(() => pluginCtrl.direct()));
    else directReader.invalidate();
    if (props.ctx.host.workbenchRead && pluginCtrl.target.projectId && pluginCtrl.serviceGeneration) {
      tasks.push(connectionsReader.load(() => pluginCtrl.connections()));
      tasks.push(hooksReader.load(() => pluginCtrl.hooks()));
    } else {
      connectionsReader.invalidate();
      hooksReader.invalidate();
    }
    // 每个 reader 独立发布结果，目录与上传权限不等待 MCP 或钩子。
    bump();
    await Promise.all(tasks.map(async task => {
      await task;
      if (!disposed) bump();
    }));
  };

  queueMicrotask(() => {
    if (!disposed) void loadAll();
  });

  const togglePlugin = async (item: WorkbenchManagedPluginDetail, enabled: boolean) => {
    const owner = pluginCtrl;
    if (!getCanWrite() || owner.pending || busy() || getCatalog()?.data.includes(item) !== true) return;
    busy.set(true);
    errorText.set("");
    try {
      await owner.store({ operation: "pluginConfigure", id: item.id, scope: "project", enabled }, item.revision);
      if (!disposed && owner === pluginCtrl) await loadAll();
    } catch (error) {
      if (!disposed && owner === pluginCtrl) errorText.set(errMsg(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const handleUploadZip = async () => {
    if (busy() || pluginCtrl.pending || !getCanWrite()) return;
    const owner = pluginCtrl;
    const catalog = getCatalog();
    errorText.set("");
    noticeText.set("");
    try {
      busy.set(true);
      const archivePath = await owner.pickArchive();
      if (!archivePath || disposed || owner !== pluginCtrl || !getCanWrite() ||
          !catalog || catalog !== getCatalog()) return;
      await owner.manage({
        operation: "pluginArchiveImport",
        path: archivePath,
        expectedRevision: catalog.revision,
      });
      if (!disposed) {
        noticeText.set(tr("Plugin archive imported."));
        await loadAll();
      }
    } catch (error) {
      if (!disposed) errorText.set(errMsg(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const handleCheckPending = async (targetCtrl: PluginController | SkillsController) => {
    if (!targetCtrl.pending || targetCtrl.pending.sending) return;
    errorText.set("");
    noticeText.set("");
    try {
      const outcome = await targetCtrl.check();
      if (disposed) return;
      if (outcome === "accepted") {
        noticeText.set(props.ctx.copy().unknownConfirmed);
        await loadAll();
      } else if (outcome === "rejected") {
        errorText.set(props.ctx.copy().unknownRejected);
      } else {
        noticeText.set(props.ctx.copy().unknownStillPending);
      }
    } catch (error) {
      if (!disposed) errorText.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const getCatalog = () => {
    void tick();
    return catalogReader.state.kind === "ready" ? catalogReader.state.value : null;
  };
  const getDirect = () => {
    void tick();
    return directReader.state.kind === "ready" ? directReader.state.value : null;
  };
  const getConnections = () => {
    void tick();
    return connectionsReader.state.kind === "ready" ? connectionsReader.state.value : null;
  };
  const getHooks = () => {
    void tick();
    return hooksReader.state.kind === "ready" ? hooksReader.state.value : null;
  };
  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);
  const dismissed = new WeakSet<object>();
  const readNotice = (title: string, state: SettingsReader<unknown>["state"], catalog = false) => {
    if (state.kind !== "error" || dismissed.has(state)) return null;
    return (
      <SettingsNotice testID={catalog ? "settings.plugins.loadError" : "settings.plugins.readError"}
        tone="error" title={title} message={errMsg(state.error)}
        action={
          <View class="flex-row gap-1">
            <Button testID="settings.plugins.retryRead" variant="outline" size="xs"
              onPress={() => activeSegment() === "skills" ? refreshSkills?.() : void loadAll()}>{tr("Retry")}</Button>
            <Button testID="settings.plugins.dismissRead" variant="ghost" size="xs"
              onPress={() => { dismissed.add(state); bump(); }}>{tr("Dismiss")}</Button>
          </View>
        } />
    );
  };
  const canManage = () => props.ctx.caps().canWritePlugins && !props.ctx.caps().readOnly;
  const getCanWrite = () => canManage() && getCatalog()?.userOnly === false;
  const getActiveThreadId = () => {
    const activeProj = resolveProject();
    if (!activeProj || activeProj.threads.length === 0) return undefined;
    const active = props.activeTarget?.();
    if (active?.projectId === activeProj.projectId && activeProj.threads.some((t) => t.threadId === active.threadId)) {
      return active.threadId;
    }
    return undefined;
  };

  return (
    <View testID="settings.page.plugins" style={{ gap: tokens.spacing.md }}>
      {() => {
        void tick();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const canWrite = canManage() && (activeSegment() !== "plugins" || !getCatalog()?.userOnly);
        const projects = props.projects();
        const pPending = pluginCtrl.pending;
        const sPending = skillsCtrl.pending;

        return (
          <View style={{ gap: tokens.spacing.md }}>
            {!canWrite && !props.ctx.caps().olderHost && props.ctx.host.authority?.()?.capabilities && !(activeSegment() === "plugins" && getCatalog()?.userOnly) ? (
              <SettingsNotice testID="settings.plugins.readOnly" tone="info" compact message={props.ctx.copy().plugins.readOnlyHint} />
            ) : null}

            {pPending ? (
              <SettingsNotice
                testID="settings.plugins.pendingLock"
                tone="warning"
                title={props.ctx.copy().unknownPendingTitle}
                message={
                  pPending.checkNote ||
                  tr("Pending {0}. Check Host status before retrying.", formatPendingOperation(pPending.operation))
                }
                action={
                  <Button
                    testID="settings.plugins.checkPending"
                    variant="outline"
                    size="xs"
                    disabled={pPending.sending}
                    onPress={() => void handleCheckPending(pluginCtrl)}
                  >
                    {pPending.sending ? props.ctx.copy().checkingStatus : props.ctx.copy().checkStatus}
                  </Button>
                }
              />
            ) : null}

            {sPending ? (
              <SettingsNotice
                testID="settings.skills.pendingLock"
                tone="warning"
                title={props.ctx.copy().unknownPendingTitle}
                message={
                  sPending.checkNote ||
                  tr("Pending {0}. Check Host status before retrying.", formatPendingOperation(sPending.operation))
                }
                action={
                  <Button
                    testID="settings.skills.checkPending"
                    variant="outline"
                    size="xs"
                    disabled={sPending.sending}
                    onPress={() => void handleCheckPending(skillsCtrl)}
                  >
                    {sPending.sending ? props.ctx.copy().checkingStatus : props.ctx.copy().checkStatus}
                  </Button>
                }
              />
            ) : null}

            {errorText() ? (
              <SettingsNotice testID="settings.plugins.error" tone="error" message={errorText()} />
            ) : null}
            {noticeText() ? (
              <Text testID="settings.plugins.notice" style={{ fontSize: tokens.typography.meta, color: palette.successText }}>{noticeText()}</Text>
            ) : null}

            {/* 顶部项目作用域 + 刷新 */}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.sm }}>
              {projects.length > 1 ? (
                <Select testID="settings.plugins.project.select" size="sm" value={selectedProjectId()}
                  items={projects.map((p) => ({ value: p.projectId, title: p.name }))}
                  onChange={(e) => { if (e.value) { selectedProjectId.set(e.value); openPluginId.set(null); rebindControllers(); void loadAll(); } }} />
              ) : projects.length === 1 ? (
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>{`${l("Managed project", "当前项目")} · ${projects[0].name}`}</Text>
              ) : <View />}
              <Button variant="ghost" size="xs" iconOnly accessibilityLabel={props.ctx.copy().refresh}
                testID="settings.plugins.refresh" onPress={() => {
                  void loadAll();
                  refreshSkills?.();
                }}>
                <Icon icon={RefreshCw} size={13} class={iconClassFor(scheme, "muted")} />
              </Button>
            </View>
          </View>
        );
      }}

      <View testID="settings.plugins.tabs" style={{ gap: tokens.spacing.md }}>
        <View
          testID="settings.plugins.tabsList"
          style={{
            flexDirection: "row",
            alignSelf: "flex-start",
            alignItems: "center",
            gap: 2,
            padding: 3,
            borderRadius: tokens.radius.pill,
            borderWidth: hairlineTokens(colorScheme()).width,
            borderColor: hairlineTokens(colorScheme()).resting,
            backgroundColor: surfacePalette(colorScheme()).surface,
          }}
        >
          {() => (["plugins", "mcp", "skills", "marketplaces"] as const).map(id => {
            const active = activeSegment() === id;
            const pill = elevatedTabPillColors(colorScheme(), active);
            return (
              <Button
                testID={`settings.plugins.tab.${id}`}
                variant="ghost"
                style={pill.style}
                labelStyle={pill.labelStyle}
                accessibilityState={{ selected: active }}
                size="xs"
                onPress={() => activeSegment.set(id)}
              >
                {{ plugins: tr("Plugins"), mcp: l("MCP", "MCP 服务"), skills: tr("Skills"),
                   marketplaces: l("Marketplace", "市场") }[id]}
              </Button>
            );
          })}
        </View>

        {() => {
          void tick();
          switch (activeSegment()) {
            case "plugins": return readNotice(l("Plugin hooks", "插件钩子"), hooksReader.state);
            case "mcp": return <View>
              {readNotice(l("MCP servers", "MCP 服务"), directReader.state)}
              {readNotice(l("MCP connections", "MCP 连接"), connectionsReader.state)}
            </View>;
            case "skills": return <View>
              {readNotice(l("User skills", "用户技能"), skillReaders.user.state)}
              {readNotice(l("Project skills", "项目技能"), skillReaders.project.state)}
              {readNotice(l("Managed skills", "受管技能"), skillReaders.managed.state)}
            </View>;
            case "marketplaces": return readNotice(l("Marketplace sources", "市场来源"), catalogReader.state, true);
          }
        }}

        {/* 分段 1：Plugins 市场 & 详情 */}
        {() => activeSegment() === "plugins" ? (
          <View>
          {() => {
            const detailId = openPluginId();
            if (detailId) {
              // 仅读取未追踪的 catalogReader 快照判断初始命中，避免 tick 变更时整颗卸载重建 PluginDetailPanel 丢失报错/状态
              const initialMatch =
                catalogReader.state.kind === "ready"
                  ? catalogReader.state.value.data.find((p) => p.id === detailId) ?? null
                  : null;
              if (initialMatch) {
                return (
                  <PluginDetailPanel
                    controller={() => pluginCtrl}
                    plugin={() =>
                      getCatalog()?.data.find((p) => p.id === detailId) ?? initialMatch
                    }
                    catalogRevision={() => getCatalog()?.revision ?? 0}
                    connections={getConnections}
                    hooks={getHooks}
                    canWrite={getCanWrite}
                    hasProject={() => Boolean(resolveProject())}
                    onBack={() => openPluginId.set(null)}
                    onChanged={loadAll}
                    externalOpener={props.ctx.externalOpener}
                  />
                );
              }
            }

            return (
              <View style={{ gap: tokens.spacing.sm }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.spacing.xs }}>
                  <Text style={{ flex: 1, minWidth: 100, fontSize: tokens.typography.body, fontWeight: "600", color: surfacePalette(colorScheme()).text }}>
                    {marketView() === "managed" ? props.ctx.copy().plugins.installed : marketView() === "public" ? tr("Public Market") : tr("Personal Market")}
                  </Text>
                  <View style={{ width: 220 }}>
                    <SettingsSearchInput testID="settings.plugins.search" size="sm"
                      placeholder={tr("Search plugins…")} value={pluginQuery()} onChange={(e) => pluginQuery.set(e.value)} />
                  </View>
                  {marketView() === "managed" ? (
                    <Button variant="outline" size="xs" testID="settings.plugins.view.public" onPress={() => marketView.set("public")}>
                      {l("Browse marketplace", "浏览市场")}
                    </Button>
                  ) : (
                    <ToggleGroup testID="settings.plugins.marketView" variant="outline" size="xs" value={[marketView()]}
                      onChange={(e) => { const v = e.value?.[0]; if (v === "managed" || v === "public" || v === "personal") marketView.set(v); }}>
                      <ToggleGroupItem style={selectedFill(marketView() === "managed")} value="managed" testID="settings.plugins.view.managed">{props.ctx.copy().plugins.installed}</ToggleGroupItem>
                      <ToggleGroupItem style={selectedFill(marketView() === "public")} value="public" testID="settings.plugins.view.public">{tr("Public Market")}</ToggleGroupItem>
                      <ToggleGroupItem style={selectedFill(marketView() === "personal")} value="personal" testID="settings.plugins.view.personal">{tr("Personal Market")}</ToggleGroupItem>
                    </ToggleGroup>
                  )}
                  <Button variant="default" size="xs" testID="settings.plugins.uploadZip"
                    disabled={!getCanWrite() || (void tick(), Boolean(pluginCtrl.pending)) || busy() || !resolveProject()}
                    onPress={() => void handleUploadZip()}>
                    {l("Add", "上传 ZIP")}
                  </Button>
                </View>

                  {() => {
                    const scheme = colorScheme();
                    const palette = surfacePalette(scheme);
                    const catalog = getCatalog();
                    return (
                      <View style={{ gap: tokens.spacing.xs }}>
                        {catalog?.errors && catalog.errors.length > 0 ? (
                          <SettingsNotice
                            testID="settings.plugins.catalogErrors"
                            tone="warning"
                            compact
                            message={catalog.errors.join(" · ")}
                          />
                        ) : null}

                        {catalogReader.state.kind === "idle" || catalogReader.state.kind === "loading" ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}>
                            <Spinner size="sm" />
                            <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                              {tr("Loading plugins…")}
                            </Text>
                          </View>
                        ) : catalogReader.state.kind === "error" ? (
                          readNotice(l("Plugin catalog", "插件目录"), catalogReader.state, true)
                        ) : catalog ? (
                          (() => {
                            const rows = pluginRows(catalog, marketView(), pluginQuery());
                            if (rows.length === 0) {
                              return (
                                <Text
                                  style={{
                                    fontSize: tokens.typography.meta,
                                    color: palette.muted,
                                    padding: tokens.spacing.sm,
                                  }}
                                >
                                  {marketView() === "managed" && !pluginQuery().trim()
                                    ? tr("No plugins installed yet.") : tr("No plugins match this view.")}
                                </Text>
                              );
                            }
                            return <View style={{ gap: tokens.spacing.sm }}>{rows.map((row) => {
                              const item = row.item;
                              const title = extensionName(item.displayName?.trim() || item.name, item.id);
                              const showInspect = !item.installed || catalog.userOnly;
                              return (
                                <View testID={`settings.plugins.item.${item.id}`}
                                  style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.md,
                                    padding: tokens.spacing.md, borderRadius: tokens.radius.md, backgroundColor: palette.surface }}>
                                  <Button variant="ghost" size="sm" testID={`settings.plugins.open.${item.id}`}
                                    accessibilityLabel={showInspect ? `${title}, ${tr("Inspect")}` : title}
                                    onPress={() => openPluginId.set(item.id)}
                                    style={{ flex: 1, justifyContent: "flex-start", paddingLeft: 0, paddingRight: 0, height: "auto" }}>
                                    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: tokens.spacing.md }}>
                                      <View class="w-7 h-7 rounded-(--radius-sm) bg-background items-center justify-center">
                                        <Icon icon={item.id.endsWith("@local-mcp") ? Plug : Package} size={15} class={iconClassFor(scheme, "default")} />
                                      </View>
                                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                                          <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>{title}</Text>
                                          {row.blocked ? <Badge variant="destructive">{tr("Blocked")}</Badge> : null}
                                        </View>
                                        <Text style={{ fontSize: tokens.typography.meta, color: palette.muted, numberOfLines: 1, textOverflow: "ellipsis" }}>
                                          {row.blocked ? blockedSummary(row.reasons) : item.description?.trim() || tr("No description")}
                                        </Text>
                                        {showInspect && item.components?.length ? (
                                          <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>{formatComponentKinds(item.components)}</Text>
                                        ) : null}
                                      </View>
                                    </View>
                                  </Button>
                                  {item.installed && !row.blocked && !catalog.userOnly ? (
                                    <SettingsSwitch size="sm" accessibilityLabel={title} checked={item.enabled}
                                      testID={`settings.plugins.toggle.${item.id}`}
                                      disabled={!getCanWrite() || Boolean(pluginCtrl.pending) || busy()}
                                      onChange={e => void togglePlugin(item, e.checked)} />
                                  ) : showInspect ? (
                                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>{tr("Inspect")}</Text>
                                  ) : null}
                                </View>
                              );
                            })}</View>;
                          })()
                        ) : null}
                      </View>
                    );
                  }}
                </View>
              );
          }}
          </View>
        ) : null}

        {/* 分段 2：MCP Servers 统一列表与 Form/JSON CRUD */}
        {() => activeSegment() === "mcp" ? (
          <View>
          <McpServersSection
            ctx={props.ctx}
            controller={() => pluginCtrl}
            data={() => ({
              direct: getDirect(),
              catalog: getCatalog(),
              connections: getConnections(),
            })}
            canWrite={getCanWrite}
            initialEditorOpen={props.initialMcpEditorOpen}
            onOpenPlugin={openPlugin}
            onChanged={loadAll}
          />
          </View>
        ) : null}

        {/* 分段 3：多域 Skills 浏览、详情与新建（SkillsSection 内部按 sourceId + projectId + threadId 绑定独立代际，切项目即作废全部 reader 并关闭旧详情） */}
        {() => activeSegment() === "skills" ? (
          <View>
          <SkillsSection
            ctx={props.ctx}
            controller={() => {
              rebindControllers();
              return skillsCtrl;
            }}
            selectedProject={resolveProject}
            activeThreadId={getActiveThreadId}
            pluginCatalog={() => getCatalog()?.userOnly ? null : getCatalog()}
            canWrite={canManage}
            initialSkillId={props.initialSkillId}
            onOpenPlugin={openPlugin}
            onResetManaged={() => {
              if (skillReaders.managed.state.kind !== "idle") {
                skillReaders.managed.invalidate();
                if (!disposed) bump();
              }
            }}
            registerRefresh={reload => {
              refreshSkills = reload;
              return () => {
                if (refreshSkills === reload) {
                  refreshSkills = undefined;
                  resetSkillReads();
                }
              };
            }}
          />
          </View>
        ) : null}

        {/* 分段 4：Marketplaces 源管理 */}
        {() => activeSegment() === "marketplaces" ? (
          <View>
          {() => {
            const scheme = colorScheme();
            const canWrite = getCanWrite();
            const catalog = getCatalog();
            const pPending = pluginCtrl.pending;
            return (
              <SettingsGroup
                title={tr("Marketplaces ({0})", catalog?.marketplaces.length ?? 0)}
                subtitle={tr("Manage local folders and Git repositories supplying plugin catalogs.")}
                action={
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="settings.marketplaces.syncDefault"
                      disabled={!canWrite || Boolean(pPending) || busy() || !catalog}
                      onPress={() => {
                        if (!catalog) return;
                        busy.set(true);
                        errorText.set("");
                        void pluginCtrl
                          .store({ operation: "marketplaceSyncDefault" }, catalog.revision)
                          .then(async () => {
                            if (!disposed) {
                              noticeText.set(tr("Default marketplace synced."));
                              await loadAll();
                            }
                          })
                          .catch((e) => {
                            if (!disposed) errorText.set(errMsg(e));
                          })
                          .finally(() => {
                            if (!disposed) busy.set(false);
                          });
                      }}
                    >
                      {tr("Sync Default")}
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="settings.marketplaces.updateAll"
                      disabled={!canWrite || Boolean(pPending) || busy() || !catalog}
                      onPress={() => {
                        if (!catalog) return;
                        busy.set(true);
                        errorText.set("");
                        void pluginCtrl
                          .store({ operation: "marketplaceUpdate" }, catalog.revision)
                          .then(async () => {
                            if (!disposed) {
                              noticeText.set(tr("Marketplaces updated."));
                              await loadAll();
                            }
                          })
                          .catch((e) => {
                            if (!disposed) errorText.set(errMsg(e));
                          })
                          .finally(() => {
                            if (!disposed) busy.set(false);
                          });
                      }}
                    >
                      <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                      {tr("Update All")}
                    </Button>
                    <Button
                      variant="default"
                      size="xs"
                      testID="settings.marketplaces.add"
                      disabled={!canWrite || Boolean(pPending) || busy() || !catalog}
                      onPress={() => addMarketOpen.set(true)}
                    >
                      <Icon icon={Plus} size={12} class={iconClassFor(scheme, "inverted")} />
                      {tr("Add Source")}
                    </Button>
                  </View>
                }
              >
                <View>
                  {!catalog || catalog.marketplaces.length === 0 ? (
                    <SettingsRow
                      title={tr("No marketplace sources configured")}
                      description={tr("Add a local directory or Git repository to browse and install plugins.")}
                    />
                  ) : (
                    catalog.marketplaces.map((m, idx) => (
                      <SettingsRow
                        testID={`settings.marketplaces.item.${m.name}`}
                        divider={idx > 0}
                        title={m.name}
                        description={m.sourceUrl || m.root}
                        control={
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Badge variant="outline">
                              {m.sourceUrl ? "Git" : tr("Local")}
                            </Badge>
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly
                              testID={`settings.marketplaces.remove.${m.name}`}
                              accessibilityLabel={tr("Remove {0}", m.name)}
                              disabled={!canWrite || Boolean(pPending) || busy()}
                              onPress={() => {
                                stagedRemoveMarket = m.root;
                                removeMarketTarget.set(m.root);
                              }}
                            >
                              <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "muted")} />
                            </Button>
                          </View>
                        }
                      />
                    ))
                  )}
                </View>
              </SettingsGroup>
            );
          }}
          </View>
        ) : null}
      </View>

      <AddMarketplaceDialog
        open={addMarketOpen}
        saving={busy}
        onPickFolder={props.ctx.onPickFolder}
        onAddLocal={async (root) => {
          const catalog = getCatalog();
          if (!catalog) return;
          busy.set(true);
          try {
            await pluginCtrl.store({ operation: "marketplaceAdd", root }, catalog.revision);
            addMarketOpen.set(false);
            noticeText.set(tr("Local marketplace added."));
            await loadAll();
          } finally {
            busy.set(false);
          }
        }}
        onAddGit={async (url, refName, sparsePaths) => {
          const catalog = getCatalog();
          if (!catalog) return;
          busy.set(true);
          try {
            await pluginCtrl.store(
              { operation: "marketplaceAddGit", url, refName, sparsePaths },
              catalog.revision,
            );
            addMarketOpen.set(false);
            noticeText.set(tr("Git marketplace added."));
            await loadAll();
          } finally {
            busy.set(false);
          }
        }}
        onClose={() => addMarketOpen.set(false)}
      />

      <AlertDialog
        open={removeMarketTarget() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) removeMarketTarget.set(null);
        }}
      >
        <AlertDialogContent testID="settings.marketplaces.removeDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Remove Marketplace Source?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("Remove marketplace source \"{0}\"?", removeMarketTarget() ?? "")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => removeMarketTarget.set(null)}>
              {tr("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.marketplaces.removeConfirm"
              onPress={() => {
                const root = removeMarketTarget() ?? stagedRemoveMarket;
                stagedRemoveMarket = null;
                const catalog = getCatalog();
                removeMarketTarget.set(null);
                if (!root || !catalog) return;
                busy.set(true);
                errorText.set("");
                void pluginCtrl
                  .store({ operation: "marketplaceRemove", root }, catalog.revision)
                  .then(async () => {
                    if (!disposed) {
                      noticeText.set(tr("Marketplace removed."));
                      await loadAll();
                    }
                  })
                  .catch((e) => {
                    if (!disposed) errorText.set(errMsg(e));
                  })
                  .finally(() => {
                    if (!disposed) busy.set(false);
                  });
              }}
            >
              {tr("Remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}
