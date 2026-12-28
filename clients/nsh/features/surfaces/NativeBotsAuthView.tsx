import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { TitleBar } from "nsh/base";
import { Icon } from "nsh-icon";
import { AlertCircle, ArrowLeft, Bot, PanelLeft } from "nsh-icon-lucide";
import { Button, Input, Spinner, Tooltip } from "nsh-longbridge";
import { isConfirmedDefiniteRejection } from "../../../client-ts/src/composer-session/index.ts";
import { isPlainRecord } from "../../shared/hostRpcError";
import { tr } from "../../shared/i18n";
import { TITLE_BAR_HEIGHT, iconClassFor } from "../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import type { SettingsTarget, SettingsTransport } from "../settings/controls/wire";

type Operation = "login" | "register" | "logout" | "configureGateway";
type Status = { kind: "configured" | "unconfigured"; url: string; signedIn: boolean; name: string };
export type PendingBotCommand = { commandId: string; operation: Operation; url: string };

function decodeStatus(raw: unknown): Status {
  if (
    !isPlainRecord(raw) ||
    typeof raw.gatewayUrl !== "string" ||
    typeof raw.signedIn !== "boolean" ||
    raw.configCorrupt === true ||
    (raw.signedIn && !raw.gatewayUrl.trim())
  )
    throw Error("Invalid Bot status");
  const url = raw.gatewayUrl.trim();
  const user = isPlainRecord(raw.user) ? raw.user : {};
  const name =
    (typeof user.displayName === "string" && user.displayName.trim()) ||
    (typeof user.username === "string" && user.username.trim()) ||
    "";
  return { kind: url ? "configured" : "unconfigured", url, signedIn: raw.signedIn, name };
}

function commandResult(raw: unknown, { commandId, operation }: PendingBotCommand) {
  if (
    !isPlainRecord(raw) ||
    raw.method !== "bots.command" ||
    raw.commandId !== commandId ||
    raw.submissionUnknown !== false
  )
    return;
  const declined = tr("Bot service declined the request.");
  if (raw.admissionState === "rejected") return declined;
  const receipt = raw.receipt;
  if (raw.admissionState !== "accepted" || !isPlainRecord(receipt) || receipt.submissionUnknown === true)
    return;
  const auth = operation === "login" || operation === "register";
  if (receipt.ok === false) {
    if (receipt.code === "stale_auth_response") return tr("Sign-in status changed. Refresh and try again.");
    if (auth && (receipt.status === 401 || receipt.code === "invalid_credentials"))
      return tr("Incorrect username or password.");
    return declined;
  }
  if (operation !== "configureGateway" && receipt.ok !== true) return;
  const status = decodeStatus(auth ? receipt.gatewayStatus : receipt.status);
  if ((auth && !status.signedIn) || (operation === "logout" && status.signedIn)) return;
  return status;
}

/**
 * 原生 AReaL Bot 登录与地址配置视图（1:1 对齐 Electron BotAuthGate）：
 * - 复用 Host 既有 `bots.read`（status）与 `bots.command`（configureGateway / login / register / logout）；
 * - 未配置 Bot 服务地址时呈现静默居中引导卡与 "Configure URL" 入口，绝不伪造登录态或回退到生硬报错页。
 */
export function NativeBotsAuthView(props: {
  host: ShellHostAdapter & Partial<SettingsTransport>;
  pending: Map<string, PendingBotCommand>;
  sidebarVisible: boolean;
  headerPaddingLeft: number;
  onExpandSidebar?: () => void;
  onOpenMobileSettings?: () => void;
  onBackToChat: () => void;
}) {
  const mode = signal<"login" | "register">("login");
  const username = signal("");
  const password = signal("");
  const displayName = signal("");
  const state = signal<Status | { kind: "loading" | "error" }>({ kind: "loading" });
  const submitting = signal(false);
  const configuringUrl = signal(false);
  const urlDraft = signal("");
  const errorText = signal("");
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const buildTarget = (): SettingsTarget | null => {
    const authority = props.host.authority?.();
    const identity = props.host.connectionIdentity?.();
    if (!authority || !identity) return null;
    return { hostId: authority.hostId, ...identity, sourceId: "local" };
  };
  const current = (target: SettingsTarget) => {
    const next = buildTarget();
    return (
      !disposed &&
      next?.hostId === target.hostId &&
      next.connectionId === target.connectionId &&
      next.generation === target.generation
    );
  };
  const canBotsWrite = () => {
    const caps = props.host.authority?.()?.capabilities;
    return Boolean(
      props.host.settingsRequest && caps?.canManage && caps.writeMethods?.includes("bots.command"),
    );
  };
  const apply = (status: Status) => {
    state.set(status);
    configuringUrl.set(false);
    urlDraft.set(status.url);
    if (status.signedIn) password.set("");
  };
  const loadStatus = async () => {
    const target = buildTarget();
    state.set({ kind: "loading" });
    if (!target || !props.host.settingsRequest) return state.set({ kind: "error" });
    try {
      const status = decodeStatus(
        await props.host.settingsRequest(target, {
          method: "bots.read",
          params: { operation: "status" },
        }),
      );
      if (!current(target)) throw Error("Target changed");
      // Bot 写账本不支持 command.read。只读核对预期状态，未证实时保留原身份，绝不重发。
      const pending = props.pending.get(target.hostId);
      if (
        pending &&
        (pending.operation === "configureGateway"
          ? status.url === pending.url
          : status.url === pending.url && status.signedIn === (pending.operation !== "logout"))
      ) {
        props.pending.delete(target.hostId);
      }
      errorText.set(
        props.pending.has(target.hostId) ? tr("Bot request unconfirmed. Refresh to check status.") : "",
      );
      apply(status);
    } catch {
      if (!disposed) state.set({ kind: "error" });
    }
  };
  void loadStatus();

  const submit = async (operation: Operation) => {
    const target = buildTarget();
    const status = state();
    if (
      !target ||
      !props.host.settingsRequest ||
      !canBotsWrite() ||
      submitting() ||
      !("url" in status) ||
      props.pending.has(target.hostId)
    )
      return;
    const params: Record<string, unknown> = { operation };
    if (operation === "configureGateway") {
      if (!urlDraft().trim()) return;
      params.gatewayUrl = urlDraft().trim();
    } else if (operation !== "logout") {
      if (!status.url || username().trim().length < 2 || password().length < 4) return;
      params.username = username().trim();
      params.password = password();
      if (operation === "register" && displayName().trim()) params.displayName = displayName().trim();
    }
    const commandId = crypto.randomUUID();
    const pending = {
      operation,
      commandId,
      url: operation === "configureGateway" ? urlDraft().trim() : status.url,
    };
    props.pending.set(target.hostId, pending);
    submitting.set(true);
    errorText.set("");
    try {
      const result = commandResult(
        await props.host.settingsRequest(target, {
          method: "bots.command",
          params,
          commandId,
        }),
        pending,
      );
      if (!current(target) || props.pending.get(target.hostId) !== pending) return;
      if (!result) return await loadStatus();
      props.pending.delete(target.hostId);
      if (typeof result === "string") errorText.set(result);
      else apply(result);
    } catch (error) {
      if (!current(target) || props.pending.get(target.hostId) !== pending) return;
      if (isConfirmedDefiniteRejection(error, commandId)) {
        props.pending.delete(target.hostId);
        errorText.set(tr("Bot service declined the request."));
      } else await loadStatus();
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const pillSurface = (scheme: "light" | "dark", active: boolean) => ({
    backgroundColor: active ? (scheme === "dark" ? "#333336" : surfacePalette(scheme).bg) : "transparent",
    borderWidth: active ? hairlineTokens(scheme).width : 0,
    borderColor: active ? hairlineTokens(scheme).resting : "transparent",
    borderRadius: tokens.radius.pill,
  });

  return (
    <View testID="bots.native.root" style={{ flex: 1, backgroundColor: surfacePalette(colorScheme()).bg }}>
      <TitleBar
        testID="bots.titlebar"
        style={{
          height: TITLE_BAR_HEIGHT,
          backgroundColor: surfacePalette(colorScheme()).bg,
          paddingLeft: props.headerPaddingLeft,
          paddingRight: tokens.spacing.md,
          flexDirection: "row",
          alignItems: "center",
          gap: tokens.spacing.sm,
        }}
      >
        {() =>
          !props.sidebarVisible && props.onExpandSidebar ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              testID="sidebar.expand"
              accessibilityLabel={tr("Show sidebar")}
              tooltip={<Tooltip>{tr("Show sidebar")}</Tooltip>}
              onPress={props.onExpandSidebar}
            >
              <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          ) : null
        }
        <Button variant="ghost" size="sm" testID="bots.backToChat" onPress={props.onBackToChat}>
          <Icon icon={ArrowLeft} size={14} class={iconClassFor(colorScheme(), "muted")} />
          {tr("Back to chat")}
        </Button>
        <Text
          style={{
            fontSize: tokens.typography.body,
            fontWeight: "600",
            color: surfacePalette(colorScheme()).text,
          }}
        >
          AReaL Bot
        </Text>
      </TitleBar>

      <Scroll style={{ flex: 1 }}>
        <View
          style={{
            flex: 1,
            minHeight: 620,
            alignItems: "center",
            justifyContent: "center",
            padding: tokens.spacing.xl,
          }}
        >
          {() => {
            const scheme = colorScheme();
            const palette = surfacePalette(scheme);
            const status = state();
            const hasGateway = status.kind === "configured";
            const writable =
              canBotsWrite() && !submitting() && !props.pending.has(buildTarget()?.hostId ?? "");
            const canSubmit = () =>
              hasGateway &&
              writable &&
              username().trim().length >= 2 &&
              password().length >= 4 &&
              !submitting();

            return (
              <View
                testID="bots.auth.card"
                style={{
                  width: 396,
                  maxWidth: "100%",
                  padding: 28,
                  borderRadius: tokens.radius.lg,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.bg,
                  gap: tokens.spacing.lg,
                }}
              >
                {/* 顶部 Mascot 与标题 */}
                <View style={{ alignItems: "center", gap: 8 }}>
                  <View
                    style={{
                      width: 52,
                      height: 52,
                      borderRadius: 26,
                      backgroundColor: "#10b981",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Icon icon={Bot} size={26} class="text-white" />
                  </View>
                  <Text
                    style={{
                      fontSize: 20,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    AReaL Bot
                  </Text>
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      color: palette.muted,
                      textAlign: "center",
                      lineHeight: 18,
                    }}
                  >
                    {tr("Sign in to sync your bots, memory, and background tasks across mobile and desktop.")}
                  </Text>
                </View>

                {!("url" in status) ? (
                  status.kind === "loading" ? (
                    <Spinner size="sm" />
                  ) : (
                    <View style={{ gap: tokens.spacing.sm }}>
                      <Text role="alert" style={{ color: palette.warningText }}>
                        {tr("Unable to read Bot service status.")}
                      </Text>
                      <Button testID="bots.auth.retry" variant="outline" onPress={() => void loadStatus()}>
                        {tr("Retry")}
                      </Button>
                    </View>
                  )
                ) : (
                  <View style={{ gap: tokens.spacing.md }}>
                    {errorText() ? (
                      <Text
                        testID="bots.auth.error"
                        role="alert"
                        style={{
                          fontSize: tokens.typography.meta,
                          color: palette.warningText,
                        }}
                      >
                        {errorText()}
                      </Text>
                    ) : null}
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: tokens.spacing.xs,
                      }}
                    >
                      <Text
                        style={{
                          flex: 1,
                          color: palette.muted,
                          fontSize: tokens.typography.meta,
                        }}
                      >
                        {status.url}
                      </Text>
                      {hasGateway && writable ? (
                        <Button
                          testID="bots.auth.configureUrl"
                          variant="ghost"
                          size="xs"
                          onPress={() => configuringUrl.set(true)}
                        >
                          {tr("Edit")}
                        </Button>
                      ) : null}
                      <Button
                        testID="bots.auth.refresh"
                        size="xs"
                        variant="ghost"
                        disabled={submitting()}
                        onPress={() => void loadStatus()}
                      >
                        {tr("Refresh")}
                      </Button>
                    </View>
                    {status.signedIn && !configuringUrl() ? (
                      <View
                        testID="bots.auth.signedIn"
                        style={{ gap: tokens.spacing.md, alignItems: "center" }}
                      >
                        <Text
                          style={{
                            fontSize: tokens.typography.body,
                            fontWeight: "500",
                            color: palette.text,
                          }}
                        >
                          {status.name || tr("Signed in")}
                        </Text>
                        <Text
                          style={{
                            fontSize: tokens.typography.meta,
                            color: palette.muted,
                            textAlign: "center",
                          }}
                        >
                          {tr("Bots service is configured and signed in.")}
                        </Text>
                        <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                          {props.onOpenMobileSettings ? (
                            <Button variant="outline" size="sm" onPress={props.onOpenMobileSettings}>
                              {tr("Open Bots settings")}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!writable}
                            onPress={() => void submit("logout")}
                          >
                            {tr("Sign out")}
                          </Button>
                        </View>
                      </View>
                    ) : (
                      <View style={{ gap: tokens.spacing.md }}>
                        {/* 未配置 Bot 服务地址提示卡 */}
                        {!hasGateway || configuringUrl() ? (
                          <View
                            testID={hasGateway ? "bots.auth.gatewayEdit" : "bots.auth.gatewayMissing"}
                            style={{
                              padding: 12,
                              borderRadius: tokens.radius.md,
                              borderWidth: 1,
                              borderColor: palette.border,
                              backgroundColor: palette.surface,
                              gap: 10,
                            }}
                          >
                            {!hasGateway ? (
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "flex-start",
                                  gap: 8,
                                }}
                              >
                                <View style={{ paddingTop: 2 }}>
                                  <Icon icon={AlertCircle} size={14} class={iconClassFor(scheme, "muted")} />
                                </View>
                                <Text
                                  style={{
                                    flex: 1,
                                    fontSize: tokens.typography.meta,
                                    color: palette.text,
                                    lineHeight: 18,
                                  }}
                                >
                                  {`${tr("Configure Bot service URL first")}: ${tr("Ask your Bot service administrator for the URL, then configure it to sign in or register.")}`}
                                </Text>
                              </View>
                            ) : null}
                            {configuringUrl() ? (
                              <View style={{ gap: tokens.spacing.xs }}>
                                <Input
                                  testID="bots.auth.gatewayUrlInput"
                                  size="sm"
                                  accessibilityLabel={tr("Bot service URL")}
                                  placeholder="https://bots.example"
                                  value={urlDraft()}
                                  onChange={(e) => urlDraft.set(e.value)}
                                />
                                <View
                                  style={{
                                    flexDirection: "row",
                                    gap: tokens.spacing.xs,
                                  }}
                                >
                                  <Button
                                    testID="bots.auth.gatewayUrlSave"
                                    variant="default"
                                    size="xs"
                                    disabled={!writable || !urlDraft().trim()}
                                    onPress={() => void submit("configureGateway")}
                                  >
                                    {tr("Save")}
                                  </Button>
                                  <Button variant="ghost" size="xs" onPress={() => configuringUrl.set(false)}>
                                    {tr("Cancel")}
                                  </Button>
                                </View>
                              </View>
                            ) : writable ? (
                              <View style={{ alignItems: "flex-start" }}>
                                <Button
                                  testID="bots.auth.configureUrl"
                                  variant="default"
                                  size="xs"
                                  onPress={() => configuringUrl.set(true)}
                                >
                                  {tr("Configure URL")}
                                </Button>
                              </View>
                            ) : null}
                          </View>
                        ) : null}

                        {/* Sign in | Create account 分段切换 */}
                        <View
                          testID="bots.auth.mode"
                          style={{
                            flexDirection: "row",
                            alignSelf: "flex-start",
                            alignItems: "center",
                            gap: 2,
                            padding: 3,
                            borderRadius: tokens.radius.pill,
                            borderWidth: hairlineTokens(scheme).width,
                            borderColor: hairlineTokens(scheme).resting,
                            backgroundColor: palette.surface,
                          }}
                        >
                          {(["login", "register"] as const).map((tab) => {
                            const active = mode() === tab;
                            return (
                              <Button
                                testID={`bots.auth.tab.${tab}`}
                                variant="ghost"
                                size="xs"
                                style={pillSurface(scheme, active)}
                                labelStyle={{
                                  color: active ? palette.text : palette.muted,
                                  fontWeight: active ? "600" : "400",
                                }}
                                onPress={() => {
                                  mode.set(tab);
                                  errorText.set("");
                                }}
                              >
                                {tab === "login" ? tr("Sign in") : tr("Create account")}
                              </Button>
                            );
                          })}
                        </View>

                        {/* 用户名 / 密码表单 */}
                        <View style={{ gap: tokens.spacing.sm }}>
                          <View style={{ gap: 4 }}>
                            <Text
                              style={{
                                fontSize: tokens.typography.meta,
                                fontWeight: "500",
                                color: palette.text,
                              }}
                            >
                              {tr("Username")}
                            </Text>
                            <Input
                              testID="bots.auth.username"
                              size="sm"
                              accessibilityLabel={tr("Username")}
                              placeholder={tr("Enter username")}
                              value={username()}
                              onChange={(e) => username.set(e.value)}
                            />
                          </View>

                          {mode() === "register" ? (
                            <View style={{ gap: 4 }}>
                              <Text
                                style={{
                                  fontSize: tokens.typography.meta,
                                  fontWeight: "500",
                                  color: palette.text,
                                }}
                              >
                                {tr("Display name (optional)")}
                              </Text>
                              <Input
                                testID="bots.auth.displayName"
                                size="sm"
                                accessibilityLabel={tr("Display name (optional)")}
                                placeholder={tr("e.g. Alex")}
                                value={displayName()}
                                onChange={(e) => displayName.set(e.value)}
                              />
                            </View>
                          ) : null}

                          <View style={{ gap: 4 }}>
                            <Text
                              style={{
                                fontSize: tokens.typography.meta,
                                fontWeight: "500",
                                color: palette.text,
                              }}
                            >
                              {tr("Password")}
                            </Text>
                            <Input
                              testID="bots.auth.password"
                              size="sm"
                              masked
                              accessibilityLabel={tr("Password")}
                              placeholder={tr("At least 4 characters")}
                              value={password()}
                              onChange={(e) => password.set(e.value)}
                            />
                          </View>
                        </View>

                        <Button
                          testID="bots.auth.submit"
                          variant="default"
                          size="md"
                          disabled={!canSubmit() || configuringUrl()}
                          onPress={() => void submit(mode())}
                          style={{ width: "100%", borderRadius: tokens.radius.pill }}
                        >
                          {submitting() ? <Spinner size="sm" /> : null}
                          {mode() === "register" ? tr("Create account") : tr("Sign in")}
                        </Button>
                      </View>
                    )}
                  </View>
                )}
              </View>
            );
          }}
        </View>
      </Scroll>
    </View>
  );
}
