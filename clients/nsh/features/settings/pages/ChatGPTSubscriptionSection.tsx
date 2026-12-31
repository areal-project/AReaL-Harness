import { Image, Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, RefreshCw } from "nsh-icon-lucide";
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
  Input,
  Spinner,
} from "nsh-longbridge";
import type {
  MutationReceipt,
  SubscriptionNetwork,
  SubscriptionSnapshot,
} from "../../../../client-ts/generated/host-protocol";
import { SettingsGroup, SettingsNotice, SettingsRow } from "../../../components/settings-kit";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import { openExternalUrl, validateHttpUrl } from "../../../shared/urls";
import {
  SettingsReader,
  SubscriptionController,
  isFirstSignIn,
  type SettingsTarget,
} from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { StatusIndicator, type ProviderSemanticStatus } from "./ProviderCard";

// NSH 不打包应用目录以外的图片，内嵌 Electron 的 provider-icons/model-provider-openai.png 原图。
export const openaiMark =
  "data:image/png;base64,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";

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

export function ChatGPTSubscriptionSection(props: {
  title: () => string;
  ctx: SharedSettingsPageContext;
  target: () => SettingsTarget;
  canWrite: () => boolean;
  expanded: () => boolean;
  onToggleExpand: () => void;
  onChanged: () => void;
}) {
  const ctrl = new SubscriptionController(props.ctx.host, props.target());
  const reader = new SettingsReader<SubscriptionSnapshot>();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);
  const actionError = signal<string | { message: string; requestId: string }>("");
  const actionNotice = signal("");
  const confirmAuthUrl = signal<string | null>(null);
  const confirmLogoutOpen = signal(false);
  const migrateOpen = signal(false);
  let stagedAuthUrl: string | null = null;
  const migrationIdDraft = signal("");
  const proxyUrlDraft = signal("");

  let disposed = false;
  const unsubMain = ctrl.subscribe(() => {
    if (!disposed) bump();
  });
  const unsubCancel = ctrl.cancellation.subscribe(() => {
    if (!disposed) bump();
  });
  cleanup(() => {
    disposed = true;
    reader.invalidate();
    unsubMain();
    unsubCancel();
  });

  const refresh = async (preserveFeedback = false) => {
    if (disposed || !props.ctx.host.localSettings) return;
    if (!preserveFeedback) actionError.set("");
    await reader.load(() => ctrl.readAccount());
    if (!disposed) bump();
  };

  queueMicrotask(() => {
    if (!disposed) void refresh();
  });

  const runAction = async (label: string, fn: () => Promise<MutationReceipt>) => {
    actionError.set("");
    actionNotice.set("");
    try {
      const receipt = await fn();
      if (disposed) return;
      if (receipt.state === "blocked") {
        actionError.set({
          message: tr("The subscription change was blocked. Check your account settings."),
          requestId: receipt.requestId,
        });
        await refresh(true);
        return;
      }
      if (receipt.state === "acceptedPending") {
        actionNotice.set(tr("Operation accepted and awaiting Host completion."));
        await refresh(true);
        props.onChanged();
        return;
      }
      if (receipt.state === "outcomeUnknown") {
        actionError.set({
          message: tr(
            "We could not confirm the change. Check credential storage access and the operation status before trying again.",
          ),
          requestId: receipt.requestId,
        });
        return;
      }
      actionNotice.set(label);
      await refresh(true);
      props.onChanged();
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const checkPending = async (isCancel: boolean) => {
    actionError.set("");
    actionNotice.set("");
    try {
      const outcome = isCancel ? await ctrl.cancellation.check() : await ctrl.check();
      if (disposed) return;
      if (outcome === "accepted") {
        actionNotice.set(tr("Operation confirmed by Host."));
        await refresh();
        props.onChanged();
      } else if (outcome === "rejected") {
        actionError.set(tr("Original subscription operation was rejected."));
      } else {
        actionNotice.set(tr("Subscription operation is still awaiting confirmation."));
      }
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);

  return (
    <SettingsGroup
      testID="settings.models.subscriptionsGroup"
      title={l("Subscriptions", "订阅")}
    >
      {() => {
        void tick();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const state = reader.state;
        const snap = state.kind === "ready" ? state.value : null;
        const mainPending = ctrl.pending;
        const cancelPending = ctrl.cancellation.pending;
        const failure = actionError();
        const reference =
          typeof failure === "string" ? cancelPending?.id ?? mainPending?.id : failure.requestId;
        const locked = Boolean(mainPending || cancelPending);
        const writable = props.canWrite() && Boolean(props.ctx.host.localSettings);
        const expanded = props.expanded();

        const semanticStatus = (): { kind: ProviderSemanticStatus; label: string } => {
          if (state.kind === "loading" || mainPending?.sending || cancelPending?.sending) {
            return { kind: "checking", label: tr("Checking…") };
          }
          if (state.kind === "error") {
            return { kind: "error", label: l("Error", "错误") };
          }
          if (!snap) {
            return { kind: "off", label: l("Unavailable", "不可用") };
          }
          if (snap.owner === "legacy" && !isFirstSignIn(snap)) {
            return { kind: "needs_key", label: l("Needs migration", "需要迁移") };
          }
          if (snap.authenticated) {
            return { kind: "ready", label: l("Ready", "就绪") };
          }
          return { kind: "needs_key", label: l("Sign in", "需登录") };
        };

        const subtitle = () => {
          if (!props.ctx.host.localSettings) return tr("Local Host subscription bridge unavailable");
          if (state.kind === "loading" && !snap) return tr("Checking subscription account…");
          if (snap?.authenticated) {
            return `${snap.email ?? snap.activeAccountId ?? tr("ChatGPT Account")} · ${snap.planType ?? tr("Active")}`;
          }
          if (snap?.login?.loginId) return tr("Sign-in in progress");
          return tr("Sign in with your ChatGPT account to access subscription models.");
        };

        const st = semanticStatus();

        return (
          <View>
            {/* Single calm subscription row */}
            <Button
              variant="ghost"
              size="md"
              selected={expanded}
              testID="settings.models.chatgptEntry"
              accessibilityLabel={`${props.title()}, ${st.label}`}
              onPress={props.onToggleExpand}
              class="w-full h-[52px] justify-between px-0"
            >
              <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                <View class="w-7 h-7 rounded-md border border-border bg-muted items-center justify-center shrink-0">
                  <Image
                    testID="settings.models.openaiMark"
                    src={openaiMark}
                    style={{ width: 16, height: 16, borderRadius: tokens.radius.sm }}
                  />
                </View>
                <View class="flex-1 min-w-0 items-start gap-0.5">
                  <Text
                    style={{
                      fontSize: tokens.typography.body,
                      fontWeight: "500",
                      color: palette.text,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {props.title()}
                  </Text>
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      color: palette.muted,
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
                  testID="settings.models.chatgpt.status"
                  kind={st.kind}
                  label={st.label}
                />
                <Icon
                  icon={expanded ? ChevronDown : ChevronRight}
                  size={14}
                  class={iconClassFor(scheme, "muted")}
                />
              </View>
            </Button>

            {/* Expanded inline subscription panel */}
            {expanded ? (
              <View testID="settings.models.chatgptPanel" class="gap-2.5 pb-3 pt-1">
                {failure ? (
                  <SettingsNotice
                    testID="settings.models.chatgpt.error"
                    tone="error"
                    message={typeof failure === "string" ? failure : failure.message}
                    action={
                      <Button
                        size="sm"
                        variant="ghost"
                        testID="settings.models.chatgpt.dismiss"
                        onPress={() => actionError.set("")}
                      >
                        {tr("Dismiss")}
                      </Button>
                    }
                  />
                ) : null}
                {reference ? (
                  <Text class="text-[11px] text-muted-foreground">
                    {tr("Reference: {0}", reference)}
                  </Text>
                ) : null}
                {actionNotice() ? (
                  <SettingsNotice
                    testID="settings.models.chatgpt.notice"
                    tone="success"
                    compact
                    message={actionNotice()}
                  />
                ) : null}

                {mainPending ? (
                  <SettingsNotice
                    testID="settings.models.chatgpt.pendingLock"
                    tone="warning"
                    title={tr("Subscription action awaiting confirmation")}
                    message={tr("Check the status before starting another action.")}
                    action={
                      <Button
                        variant="outline"
                        size="sm"
                        testID="settings.models.chatgpt.checkPending"
                        disabled={mainPending.sending}
                        onPress={() => void checkPending(false)}
                      >
                        {mainPending.sending ? tr("Working…") : tr("Check status")}
                      </Button>
                    }
                  />
                ) : null}

                {cancelPending ? (
                  <SettingsNotice
                    testID="settings.models.chatgpt.cancelLock"
                    tone="warning"
                    title={tr("Sign-in cancellation unconfirmed")}
                    message={tr("Check the original cancel request status before retrying.")}
                    action={
                      <Button
                        variant="outline"
                        size="sm"
                        testID="settings.models.chatgpt.checkCancel"
                        disabled={cancelPending.sending}
                        onPress={() => void checkPending(true)}
                      >
                        {cancelPending.sending ? tr("Cancelling…") : tr("Check cancel")}
                      </Button>
                    }
                  />
                ) : null}

                {!props.ctx.host.localSettings ? (
                  <SettingsRow
                    title={tr("Local Host subscription bridge unavailable")}
                    description={tr(
                      "Connect through the local desktop Host to manage ChatGPT subscription sign-in.",
                    )}
                  />
                ) : state.kind === "loading" ? (
                  <View class="flex-row items-center gap-2 p-2">
                    <Spinner size="sm" />
                    <Text class="text-xs text-muted-foreground">
                      {tr("Checking subscription account…")}
                    </Text>
                  </View>
                ) : state.kind === "error" ? (
                  <SettingsNotice
                    testID="settings.models.chatgpt.loadError"
                    tone="error"
                    message={errMsg(state.error)}
                    action={
                      <Button variant="outline" size="sm" onPress={() => void refresh()}>
                        {tr("Retry")}
                      </Button>
                    }
                  />
                ) : snap ? (
                  <View>
                    <SettingsRow
                      testID="settings.models.chatgpt.statusRow"
                      title={tr("Account Status")}
                      description={
                        snap.authenticated
                          ? `${snap.email ?? snap.activeAccountId ?? tr("ChatGPT Account")} · ${snap.planType ?? tr("Active")}`
                          : snap.login?.loginId
                            ? tr("Sign-in in progress")
                            : tr("Not signed in")
                      }
                      control={
                        <Button
                          variant="ghost"
                          size="sm"
                          iconOnly
                          testID="settings.models.chatgpt.refresh"
                          accessibilityLabel={tr("Refresh")}
                          disabled={false}
                          onPress={() => void refresh()}
                        >
                          <Icon icon={RefreshCw} size={14} class={iconClassFor(scheme, "muted")} />
                        </Button>
                      }
                    />

                    {/* 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。 */}
                    {snap.owner === "legacy" && !isFirstSignIn(snap) ? (
                      <SettingsRow
                        divider
                        testID="settings.models.chatgpt.handoffRow"
                        title={l("Migrate legacy subscription", "迁移旧版订阅")}
                        description={l(
                          "Complete account migration before signing in or refreshing models.",
                          "请先完成账号迁移，再登录或刷新订阅模型。",
                        )}
                        control={
                          <Button
                            variant="ghost"
                            size="sm"
                            expandable
                            expanded={migrateOpen()}
                            testID="settings.models.chatgpt.migrateToggle"
                            onPress={() => migrateOpen.set(!migrateOpen())}
                          >
                            {l("Migrate", "迁移")}
                            <Icon
                              icon={migrateOpen() ? ChevronDown : ChevronRight}
                              size={13}
                              class={iconClassFor(scheme, "muted")}
                            />
                          </Button>
                        }
                        detail={
                          migrateOpen() ? (
                            <View
                              testID="settings.models.chatgpt.migrateSheet"
                              class="gap-2 pt-1"
                            >
                              <Input
                                testID="settings.models.chatgpt.migrationId"
                                size="sm"
                                placeholder={tr("Confirmed migration ID")}
                                value={migrationIdDraft()}
                                onChange={(e) => migrationIdDraft.set(e.value)}
                              />
                              <Input
                                testID="settings.models.chatgpt.proxyUrl"
                                size="sm"
                                placeholder={tr("Optional HTTPS proxy URL")}
                                value={proxyUrlDraft()}
                                onChange={(e) => proxyUrlDraft.set(e.value)}
                              />
                              <View class="flex-row justify-end">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  testID="settings.models.chatgpt.handoff"
                                  disabled={!writable || locked || !migrationIdDraft().trim()}
                                  onPress={() => {
                                    const proxy = proxyUrlDraft().trim();
                                    const network: SubscriptionNetwork = proxy
                                      ? { proxies: { https: proxy } }
                                      : {};
                                    void runAction(tr("Ownership migrated."), () =>
                                      ctrl.handoff(snap, migrationIdDraft().trim(), network),
                                    );
                                  }}
                                >
                                  {l("Complete migration", "完成迁移")}
                                </Button>
                              </View>
                            </View>
                          ) : undefined
                        }
                      />
                    ) : (
                      <SettingsRow
                        divider
                        testID="settings.models.chatgpt.actionsRow"
                        title={tr("Session Controls")}
                        description={
                          snap.login?.authUrl
                            ? tr(
                                "Authorization link ready. Confirm explicitly before opening in your browser.",
                              )
                            : tr(
                                "Start sign-in, refresh available subscription models, or sign out.",
                              )
                        }
                        detail={
                          <View class="flex-row flex-wrap justify-end gap-2">
                            {!snap.authenticated && !snap.login?.loginId ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.beginLogin"
                                disabled={!writable || locked}
                                onPress={() =>
                                  void runAction(tr("Sign-in started."), () =>
                                    ctrl.action(snap, { kind: "begin" }),
                                  )
                                }
                              >
                                {tr("Sign in with ChatGPT")}
                              </Button>
                            ) : null}

                            {snap.login?.authUrl ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.openAuthUrl"
                                onPress={() => {
                                  stagedAuthUrl = snap.login?.authUrl ?? null;
                                  confirmAuthUrl.set(stagedAuthUrl);
                                }}
                              >
                                {tr("Open sign-in link…")}
                              </Button>
                            ) : null}

                            {snap.login?.loginId ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.cancelLogin"
                                disabled={!writable || Boolean(cancelPending)}
                                onPress={() =>
                                  void runAction(tr("Sign-in cancelled."), () =>
                                    ctrl.cancellation.cancel(snap),
                                  )
                                }
                              >
                                {tr("Cancel sign-in")}
                              </Button>
                            ) : null}

                            {snap.authenticated ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.refreshCatalog"
                                disabled={!writable || locked}
                                onPress={() =>
                                  void runAction(tr("Subscription catalog refreshed."), () =>
                                    ctrl.action(snap, { kind: "refreshCatalog" }),
                                  )
                                }
                              >
                                {tr("Refresh models")}
                              </Button>
                            ) : null}

                            {snap.authenticated ? (
                              <Button
                                variant="destructive"
                                size="sm"
                                testID="settings.models.chatgpt.logout"
                                disabled={!writable || locked}
                                onPress={() => confirmLogoutOpen.set(true)}
                              >
                                {tr("Sign out")}
                              </Button>
                            ) : null}
                          </View>
                        }
                      />
                    )}

                    <SettingsRow
                      divider
                      testID="settings.models.chatgpt.modelsRow"
                      title={tr("Available Models ({0})", snap.models?.length ?? 0)}
                      description={
                        snap.models && snap.models.length > 0
                          ? snap.models.map((m) => m.name || m.id).join(" · ")
                          : tr("Sign in to load subscription models.")
                      }
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            <AlertDialog
              open={confirmAuthUrl() !== null}
              onOpenChange={(ev) => {
                if (!ev.open) {
                  confirmAuthUrl.set(null);
                }
              }}
            >
              <AlertDialogContent testID="settings.models.chatgpt.authConfirm">
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("Open external sign-in URL?")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr(
                      "You are about to open the ChatGPT sign-in page in your browser: {0}",
                      confirmAuthUrl() ?? "",
                    )}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    testID="settings.models.chatgpt.authConfirmCancel"
                    onPress={() => {
                      stagedAuthUrl = null;
                      confirmAuthUrl.set(null);
                    }}
                  >
                    {tr("Cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    testID="settings.models.chatgpt.authConfirmOk"
                    onPress={() => {
                      const url = confirmAuthUrl() ?? stagedAuthUrl;
                      stagedAuthUrl = null;
                      confirmAuthUrl.set(null);
                      if (!url) return;
                      const checked = validateHttpUrl(url);
                      if (!checked.ok) {
                        actionError.set(checked.reason);
                        return;
                      }
                      void openExternalUrl(checked.url, props.ctx.externalOpener).then((opened) => {
                        if (disposed) return;
                        if (opened) {
                          actionNotice.set(tr("Opened ChatGPT sign-in page in your browser."));
                        } else {
                          actionError.set(tr("Failed to open sign-in link in system browser."));
                        }
                      });
                    }}
                  >
                    {tr("Open in Browser")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>

            <AlertDialog
              open={confirmLogoutOpen()}
              onOpenChange={(ev) => {
                if (!ev.open) confirmLogoutOpen.set(false);
              }}
            >
              <AlertDialogContent testID="settings.models.chatgpt.logoutConfirm">
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {l("Sign out of ChatGPT?", "退出 ChatGPT 订阅？")}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {l(
                      "Your local ChatGPT subscription session will be disconnected until you sign in again.",
                      "退出后将断开当前本地 ChatGPT 订阅会话，需重新登录才能使用订阅模型。",
                    )}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    testID="settings.models.chatgpt.logoutCancel"
                    onPress={() => confirmLogoutOpen.set(false)}
                  >
                    {tr("Cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    testID="settings.models.chatgpt.logoutConfirmOk"
                    onPress={() => {
                      confirmLogoutOpen.set(false);
                      if (!snap) return;
                      void runAction(tr("Signed out of ChatGPT subscription."), () =>
                        ctrl.action(snap, { kind: "logout" }),
                      );
                    }}
                  >
                    {tr("Sign out")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </View>
        );
      }}
    </SettingsGroup>
  );
}
