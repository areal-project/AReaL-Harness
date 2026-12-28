import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { TitleBar } from "nsh/base";
import { Icon } from "nsh-icon";
import { AlertCircle, Bot, PanelLeft } from "nsh-icon-lucide";
import { Button, Input, Spinner, Tooltip } from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import { TITLE_BAR_HEIGHT, iconClassFor } from "../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import type { SettingsTarget, SettingsTransport } from "../settings/controls/wire";

type BotsStatusSnapshot = {
  gatewayUrl?: string;
  signedIn?: boolean;
  username?: string;
};

/**
 * 原生 AReaL Bot 登录与地址配置视图（1:1 对齐 Electron BotAuthGate）：
 * - 复用 Host 既有 `bots.read`（status）与 `bots.command`（configureGateway / login / register / logout）；
 * - 未配置 Bot 服务地址时呈现静默居中引导卡与 "Configure URL" 入口，绝不伪造登录态或回退到生硬报错页。
 */
export function NativeBotsAuthView(props: {
  host: ShellHostAdapter & Partial<SettingsTransport>;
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
  const gatewayUrl = signal("");
  const signedIn = signal(false);
  const signedInUser = signal("");
  const loading = signal(false);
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
    return {
      hostId: authority.hostId,
      generation: identity.generation,
      connectionId: identity.connectionId,
      sourceId: "local",
    };
  };

  const canBotsWrite = () => {
    const caps = props.host.authority?.()?.capabilities;
    return Boolean(
      props.host.settingsRequest &&
        caps?.canManage !== false &&
        (!caps?.writeMethods || caps.writeMethods.includes("bots.command")),
    );
  };

  const loadStatus = async () => {
    const target = buildTarget();
    if (!target || !props.host.settingsRequest) return;
    loading.set(true);
    try {
      const raw = (await props.host.settingsRequest(target, {
        method: "bots.read",
        params: { operation: "status" },
      })) as BotsStatusSnapshot | null;
      if (disposed || !raw || typeof raw !== "object") return;
      const nextUrl = typeof raw.gatewayUrl === "string" ? raw.gatewayUrl.trim() : "";
      gatewayUrl.set(nextUrl);
      if (!configuringUrl()) urlDraft.set(nextUrl);
      signedIn.set(raw.signedIn === true);
      signedInUser.set(typeof raw.username === "string" ? raw.username : "");
    } catch {
      // 未配置或只读环境保持安静的未配置态，不展示生硬内部报错。
    } finally {
      if (!disposed) loading.set(false);
    }
  };

  void loadStatus();

  const saveGatewayUrl = async () => {
    const next = urlDraft().trim();
    const target = buildTarget();
    if (!next || !target || !props.host.settingsRequest || !canBotsWrite()) return;
    submitting.set(true);
    errorText.set("");
    try {
      await props.host.settingsRequest(target, {
        method: "bots.command",
        params: { operation: "configureGateway", gatewayUrl: next },
        commandId: crypto.randomUUID(),
      });
      if (disposed) return;
      gatewayUrl.set(next);
      configuringUrl.set(false);
      void loadStatus();
    } catch (e) {
      if (!disposed) errorText.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const submitAuth = async () => {
    const target = buildTarget();
    const user = username().trim();
    const pass = password();
    if (!gatewayUrl() || user.length < 2 || pass.length < 4 || !target || !props.host.settingsRequest || !canBotsWrite()) {
      return;
    }
    submitting.set(true);
    errorText.set("");
    try {
      const op = mode() === "register" ? "register" : "login";
      const params: Record<string, unknown> = {
        operation: op,
        username: user,
        password: pass,
      };
      if (op === "register" && displayName().trim()) {
        params.displayName = displayName().trim();
      }
      await props.host.settingsRequest(target, {
        method: "bots.command",
        params,
        commandId: crypto.randomUUID(),
      });
      if (disposed) return;
      password.set("");
      await loadStatus();
    } catch (e) {
      if (!disposed) errorText.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const signOut = async () => {
    const target = buildTarget();
    if (!target || !props.host.settingsRequest || !canBotsWrite()) return;
    submitting.set(true);
    errorText.set("");
    try {
      await props.host.settingsRequest(target, {
        method: "bots.command",
        params: { operation: "logout" },
        commandId: crypto.randomUUID(),
      });
      if (!disposed) await loadStatus();
    } catch (e) {
      if (!disposed) errorText.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const pillSurface = (scheme: "light" | "dark", active: boolean) => ({
    backgroundColor: active
      ? scheme === "dark"
        ? "#333336"
        : surfacePalette(scheme).bg
      : "transparent",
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
            const hasGateway = Boolean(gatewayUrl());
            const canSubmit =
              hasGateway &&
              canBotsWrite() &&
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

                {signedIn() ? (
                  <View testID="bots.auth.signedIn" style={{ gap: tokens.spacing.md, alignItems: "center" }}>
                    <Text style={{ fontSize: tokens.typography.body, fontWeight: "500", color: palette.text }}>
                      {signedInUser() || tr("Signed in")}
                    </Text>
                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted, textAlign: "center" }}>
                      {tr("Bots service is configured and signed in.")}
                    </Text>
                    <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                      {props.onOpenMobileSettings ? (
                        <Button variant="outline" size="sm" onPress={props.onOpenMobileSettings}>
                          {tr("Open Bots settings")}
                        </Button>
                      ) : null}
                      <Button variant="ghost" size="sm" disabled={!canBotsWrite() || submitting()} onPress={() => void signOut()}>
                        {tr("Sign out")}
                      </Button>
                    </View>
                  </View>
                ) : (
                  <View style={{ gap: tokens.spacing.md }}>
                    {/* 未配置 Bot 服务地址提示卡 */}
                    {!hasGateway ? (
                      <View
                        testID="bots.auth.gatewayMissing"
                        style={{
                          padding: 12,
                          borderRadius: tokens.radius.md,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.surface,
                          gap: 10,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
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
                            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                              <Button
                                testID="bots.auth.gatewayUrlSave"
                                variant="default"
                                size="xs"
                                disabled={!canBotsWrite() || !urlDraft().trim() || submitting()}
                                onPress={() => void saveGatewayUrl()}
                              >
                                {tr("Save")}
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                onPress={() => configuringUrl.set(false)}
                              >
                                {tr("Cancel")}
                              </Button>
                            </View>
                          </View>
                        ) : (
                          <View style={{ alignItems: "flex-start" }}>
                            <Button
                              testID="bots.auth.configureUrl"
                              variant="default"
                              size="xs"
                              onPress={() => {
                                if (canBotsWrite()) configuringUrl.set(true);
                                else props.onOpenMobileSettings?.();
                              }}
                            >
                              {tr("Configure URL")}
                            </Button>
                          </View>
                        )}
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

                    {errorText() ? (
                      <Text
                        testID="bots.auth.error"
                        role="alert"
                        style={{ fontSize: tokens.typography.meta, color: palette.warningText }}
                      >
                        {statusText(errorText())}
                      </Text>
                    ) : null}

                    {/* 用户名 / 密码表单 */}
                    <View style={{ gap: tokens.spacing.sm }}>
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}>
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
                          <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}>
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
                        <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}>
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
                      disabled={!canSubmit}
                      onPress={() => void submitAuth()}
                      style={{ width: "100%", borderRadius: tokens.radius.pill }}
                    >
                      {loading() || submitting() ? <Spinner size="sm" /> : null}
                      {mode() === "register" ? tr("Create account") : tr("Sign in")}
                    </Button>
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
