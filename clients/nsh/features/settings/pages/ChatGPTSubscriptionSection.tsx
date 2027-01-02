import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Zap } from "nsh-icon-lucide";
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
  ScrollArea,
  Select,
  Separator,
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
import { FloatingPopover } from "../../../ui-kit/SurfacePrimitives";
import { openExternalUrl, validateHttpUrl } from "../../../shared/urls";
import {
  SettingsReader,
  SubscriptionController,
  isFirstSignIn,
} from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import { StatusIndicator, type ProviderSemanticStatus } from "./ProviderCard";
import { providerBrandIcon } from "./providerIcons";

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

export function resolveSubscriptionStatus(
  reader: SettingsReader<SubscriptionSnapshot>,
  ctrl: SubscriptionController,
  locale: SharedSettingsPageContext["locale"],
): { kind: ProviderSemanticStatus; label: string } {
  const l = (en: string, zh: string) => (locale() === "zh-CN" ? zh : en);
  const state = reader.state;
  const snap = state.kind === "ready" ? state.value : null;
  if (state.kind === "loading" || ctrl.pending?.sending || ctrl.cancellation.pending?.sending) {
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
}

/**
 * Unified ChatGPT (Subscription) detail pane rendered inside the 2-column Providers detail pane.
 * Supports account switcher (`select`), `+ Add account` (`begin` with `newAccount`),
 * `Refresh models`, `Test connection` (`probe`), Sign out, and available models.
 */
export function ChatGPTSubscriptionSection(props: {
  title: () => string;
  ctx: SharedSettingsPageContext;
  controller: () => SubscriptionController;
  reader: () => SettingsReader<SubscriptionSnapshot>;
  tick: () => number;
  canWrite: () => boolean;
  codexOauthHint?: () => boolean;
  onRefresh: (preserveFeedback?: boolean) => Promise<void>;
  onChanged: () => void;
}) {
  const actionError = signal<string | { message: string; requestId: string }>("");
  const actionNotice = signal("");
  const probeStatus = signal("");
  const probingModel = signal<string | null>(null);
  const probePopoverOpen = signal(false);
  const probeFilter = signal("");
  const modelProbeResults = signal<Record<string, { ok: boolean; text: string }>>({});
  const confirmAuthUrl = signal<string | null>(null);
  const confirmLogoutOpen = signal(false);
  const migrateOpen = signal(false);
  let stagedAuthUrl: string | null = null;
  const migrationIdDraft = signal("");
  const proxyUrlDraft = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);

  const runAction = async (label: string, fn: () => Promise<MutationReceipt>) => {
    actionError.set("");
    actionNotice.set("");
    probeStatus.set("");
    try {
      const receipt = await fn();
      if (disposed) return;
      if (receipt.state === "blocked") {
        actionError.set({
          message: tr("The subscription change was blocked. Check your account settings."),
          requestId: receipt.requestId,
        });
        await props.onRefresh(true);
        return;
      }
      if (receipt.state === "acceptedPending") {
        actionNotice.set(tr("Operation accepted and awaiting Host completion."));
        await props.onRefresh(true);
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
      await props.onRefresh(true);
      props.onChanged();
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    }
  };

  const runProbe = async (snap: SubscriptionSnapshot, modelId: string) => {
    if (probingModel()) return;
    probingModel.set(modelId);
    actionError.set("");
    probeStatus.set("");
    const started = Date.now();
    try {
      const receipt = await props.controller().action(snap, { kind: "probe", model: modelId });
      if (disposed) return;
      const elapsed = Math.max(1, Date.now() - started);
      if (receipt.state === "completed") {
        const msg = l(`Connected · ${elapsed}ms`, `已连接 · ${elapsed}ms`);
        probeStatus.set(`${msg} (${modelId})`);
        modelProbeResults.set({
          ...modelProbeResults(),
          [modelId]: { ok: true, text: msg },
        });
      } else if (receipt.state === "blocked") {
        const msg = tr("The subscription probe was blocked. Check your account settings.");
        actionError.set({ message: msg, requestId: receipt.requestId });
        modelProbeResults.set({
          ...modelProbeResults(),
          [modelId]: { ok: false, text: l("Failed", "失败") },
        });
      } else {
        const msg = tr("Subscription probe status is unconfirmed.");
        actionError.set({ message: msg, requestId: receipt.requestId });
      }
    } catch (error) {
      if (!disposed) {
        const msg = errMsg(error);
        actionError.set(msg);
        modelProbeResults.set({
          ...modelProbeResults(),
          [modelId]: { ok: false, text: msg },
        });
      }
    } finally {
      if (!disposed) probingModel.set(null);
    }
  };

  const checkPending = async (isCancel: boolean) => {
    actionError.set("");
    actionNotice.set("");
    try {
      const ctrl = props.controller();
      const outcome = isCancel ? await ctrl.cancellation.check() : await ctrl.check();
      if (disposed) return;
      if (outcome === "accepted") {
        actionNotice.set(tr("Operation confirmed by Host."));
        await props.onRefresh();
        props.onChanged();
      } else if (outcome === "rejected") {
        actionError.set(tr("Original subscription operation was rejected."));
      } else {
        actionNotice.set(tr("Subscription operation is still awaiting confirmation."));
      }
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    }
  };

  return (
    <View testID="settings.models.chatgptPanel" class="gap-4">
      {() => {
        void props.tick();
        const scheme = colorScheme();
        const ctrl = props.controller();
        const reader = props.reader();
        const state = reader.state;
        const snap = state.kind === "ready" ? state.value : null;
        const mainPending = ctrl.pending;
        const cancelPending = ctrl.cancellation.pending;
        const failure = actionError();
        const reference =
          typeof failure === "string" ? cancelPending?.id ?? mainPending?.id : failure.requestId;
        const locked = Boolean(mainPending || cancelPending);
        const writable = props.canWrite() && Boolean(props.ctx.host.localSettings);
        const st = resolveSubscriptionStatus(reader, ctrl, props.ctx.locale);
        const models = (snap?.models ?? []).filter((m): m is { id: string; name?: string } =>
          Boolean(m.id),
        );
        const accounts = (snap?.accounts ?? []).filter(
          (a): a is { id: string; email?: string | null; planType?: string | null } => Boolean(a.id),
        );

        const renderTestButton = () => {
          const disabled =
            !writable || locked || !snap?.authenticated || models.length === 0 || Boolean(probingModel());
          if (models.length <= 1) {
            return (
              <Button
                variant="outline"
                size="sm"
                testID="settings.models.chatgpt.probe"
                disabled={disabled}
                onPress={() => {
                  if (snap && models[0]) void runProbe(snap, models[0].id);
                }}
              >
                {probingModel() ? (
                  <Spinner size="xs" />
                ) : (
                  <Icon icon={Zap} size={13} class={iconClassFor(scheme, "default")} />
                )}
                {probingModel() ? tr("Testing…") : l("Test connection", "测试连接")}
              </Button>
            );
          }

          return (
            <FloatingPopover
              open={probePopoverOpen()}
              placement="bottom"
              align="end"
              class="w-64 p-2 gap-2"
              onOpenChange={(ev) => {
                probePopoverOpen.set(ev.open);
                if (!ev.open) probeFilter.set("");
              }}
              trigger={
                <Button
                  variant="outline"
                  size="sm"
                  testID="settings.models.chatgpt.probe"
                  disabled={disabled}
                >
                  {probingModel() ? (
                    <Spinner size="xs" />
                  ) : (
                    <Icon icon={Zap} size={13} class={iconClassFor(scheme, "default")} />
                  )}
                  {probingModel() ? tr("Testing…") : l("Test connection", "测试连接")}
                </Button>
              }
            >
              <View testID="settings.models.chatgpt.probePopover" class="gap-2">
                <Input
                  testID="settings.models.chatgpt.probeSearch"
                  size="sm"
                  placeholder={l("Pick a model to test…", "选择要测试的模型…")}
                  value={probeFilter()}
                  onChange={(e) => probeFilter.set(e.value)}
                />
                <ScrollArea class="max-h-48">
                  <View class="gap-0.5">
                    {() => {
                      const q = probeFilter().trim().toLowerCase();
                      const filtered = models.filter((m) =>
                        `${m.id} ${m.name ?? ""}`.toLowerCase().includes(q),
                      );
                      if (filtered.length === 0) {
                        return (
                          <Text class="text-xs text-muted-foreground px-2 py-1.5">
                            {l("No matching models.", "无匹配模型。")}
                          </Text>
                        );
                      }
                      return filtered.map((m) => (
                        <Button
                          variant="ghost"
                          size="sm"
                          testID={`settings.models.chatgpt.probeModel.${m.id}`}
                          class="w-full justify-start"
                          onPress={() => {
                            probePopoverOpen.set(false);
                            probeFilter.set("");
                            if (snap) void runProbe(snap, m.id);
                          }}
                        >
                          <Text class="text-xs text-foreground truncate">{m.name || m.id}</Text>
                        </Button>
                      ));
                    }}
                  </View>
                </ScrollArea>
              </View>
            </FloatingPopover>
          );
        };

        return (
          <View class="gap-4">
            {/* Detail Header */}
            <View testID="settings.models.detailHeader" class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                <View class="w-8 h-8 rounded-md border border-border bg-surface items-center justify-center shrink-0">
                  <Icon
                    testID="settings.models.providerIcon.chatgpt-siwc"
                    icon={providerBrandIcon("chatgpt-siwc")}
                    size={18}
                    class={iconClassFor(scheme, "default")}
                  />
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-sm font-semibold text-foreground truncate">
                      {props.title()}
                    </Text>
                    <StatusIndicator
                      testID="settings.models.chatgpt.status"
                      kind={st.kind}
                      label={st.label}
                    />
                  </View>
                  <Text class="text-xs text-muted-foreground truncate">
                    {l(
                      "Use your ChatGPT subscription without managing API keys.",
                      "使用 ChatGPT 订阅账号直接访问模型，无需管理 API 密钥。",
                    )}
                  </Text>
                </View>
              </View>
              <View class="flex-row items-center gap-1.5 shrink-0">
                {renderTestButton()}
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  testID="settings.models.chatgpt.refresh"
                  accessibilityLabel={tr("Refresh")}
                  onPress={() => void props.onRefresh()}
                >
                  <Icon icon={RefreshCw} size={14} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>
            </View>

            {props.codexOauthHint?.() ? (
              <SettingsNotice
                testID="settings.models.chatgpt.codexHint"
                tone="info"
                compact
                message={l(
                  "Codex CLI is signed in with ChatGPT OAuth (no OpenAI API key stored). Sign in with ChatGPT here to use your subscription.",
                  "检测到 Codex CLI 使用 ChatGPT OAuth 登录（未存 OpenAI API 密钥）。请在此处登录 ChatGPT 订阅账号。",
                )}
              />
            ) : null}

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
            {probeStatus() ? (
              <SettingsNotice
                testID="settings.models.chatgpt.probeResult"
                tone="success"
                compact
                message={probeStatus()}
              />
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

            <SettingsGroup
              testID="settings.models.chatgpt.accountGroup"
              title={l("Account", "账号")}
            >
              {!props.ctx.host.localSettings ? (
                <SettingsRow
                  title={tr("Local Host subscription bridge unavailable")}
                  description={tr(
                    "Connect through the local desktop Host to manage ChatGPT subscription sign-in.",
                  )}
                />
              ) : state.kind === "loading" && !snap ? (
                <View class="flex-row items-center gap-2 py-3">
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
                    <Button variant="outline" size="sm" onPress={() => void props.onRefresh()}>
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
                      accounts.length > 0 ? (
                        <Select
                          testID="settings.models.chatgpt.accountSelect"
                          size="sm"
                          value={snap.activeAccountId ?? accounts[0].id}
                          disabled={!writable || locked}
                          items={accounts.map((acc) => ({
                            value: acc.id,
                            title: acc.email || acc.id,
                          }))}
                          onChange={(e) => {
                            const nextId = e.value;
                            if (nextId && nextId !== snap.activeAccountId) {
                              void runAction(l("Switched ChatGPT account.", "已切换 ChatGPT 账号。"), () =>
                                ctrl.action(snap, { kind: "select", accountId: nextId }),
                              );
                            }
                          }}
                        />
                      ) : undefined
                    }
                  />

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
                          <View testID="settings.models.chatgpt.migrateSheet" class="gap-2 pt-1">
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
                          : l(
                              "Add accounts, refresh available subscription models, or sign out.",
                              "添加账号、刷新可用订阅模型或退出登录。",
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

                          {snap.authenticated && !snap.login?.loginId ? (
                            <Button
                              variant="outline"
                              size="sm"
                              testID="settings.models.chatgpt.addAccount"
                              disabled={!writable || locked}
                              onPress={() =>
                                void runAction(l("Add-account sign-in started.", "已发起添加账号登录。"), () =>
                                  ctrl.action(snap, {
                                    kind: "begin",
                                    target: { kind: "newAccount" },
                                  }),
                                )
                              }
                            >
                              <Icon icon={Plus} size={13} class={iconClassFor(scheme, "default")} />
                              {l("Add account", "添加账号")}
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
                </View>
              ) : null}
            </SettingsGroup>

            {/* Available Models */}
            <SettingsGroup
              testID="settings.models.chatgpt.modelsRow"
              title={tr("Available Models ({0})", models.length)}
            >
              {models.length === 0 ? (
                <SettingsRow title={tr("Sign in to load subscription models.")} />
              ) : (
                <View>
                  {models.map((m, idx) => {
                    const res = modelProbeResults()[m.id];
                    const busy = probingModel() === m.id;
                    return (
                      <View testID={`settings.models.chatgpt.model.${m.id}`}>
                        {idx > 0 ? <Separator /> : null}
                        <View class="flex-row items-center justify-between gap-2 py-2.5">
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text class="text-xs font-medium text-foreground truncate">
                              {m.name || m.id}
                            </Text>
                            <View class="flex-row items-center gap-1.5">
                              {m.name && m.name !== m.id ? (
                                <Text class="text-[11px] text-muted-foreground truncate">
                                  {m.id}
                                </Text>
                              ) : null}
                              {res ? (
                                <Text
                                  testID={`settings.models.chatgpt.modelResult.${m.id}`}
                                  class={
                                    res.ok
                                      ? "text-[11px] font-medium text-success"
                                      : "text-[11px] font-medium text-destructive"
                                  }
                                >
                                  {res.text}
                                </Text>
                              ) : null}
                            </View>
                          </View>
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            testID={`settings.models.chatgpt.modelTest.${m.id}`}
                            accessibilityLabel={tr("Test model {0}", m.name || m.id)}
                            disabled={!writable || locked || !snap?.authenticated || Boolean(probingModel())}
                            onPress={() => {
                              if (snap) void runProbe(snap, m.id);
                            }}
                          >
                            {busy ? (
                              <Spinner size="xs" />
                            ) : (
                              <Icon icon={Zap} size={13} class={iconClassFor(scheme, "muted")} />
                            )}
                          </Button>
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}
            </SettingsGroup>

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
    </View>
  );
}
