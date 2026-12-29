import {
  Badge,
  DelayedVisible,
  EmptyState,
  FeedbackNotice,
  Button,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Spinner,
} from "@areal/ui-web";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Laptop,
  MessageSquare,
  Monitor,
  PanelRight,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useI18n } from "../i18n/IntlProvider.js";
import type { BotServices } from "../host-bots.js";
import {
  isExternalThreadWatch,
  type PlatformConnectorProvider,
  type QuickBotTemplate,
} from "./botTypes.js";
import { useBotsWorkspace } from "./useBotsWorkspace.js";
import { BotMascot, type BotMascotMood } from "./BotMascot.js";
import { BotRoster } from "./BotRoster.js";
import { BotAuthGate } from "./BotAuthGate.js";
import { BotAccountView } from "./BotAccountView.js";
import { BotServicesView } from "./BotServicesView.js";
import { BotApprovalInbox } from "./BotApprovalInbox.js";
import { BotProgressStrip } from "./BotProgressStrip.js";
import { BotMessages } from "./BotMessages.js";
import { BotComposer, type BotComposerChip } from "./BotComposer.js";
import { BotInspectorPane } from "./BotInspectorPane.js";
import { CreateBotDialog, GatewayConfigDialog } from "./BotDialogs.js";
import { formatUserError } from "./botErrorCopy.js";
import { stripMarkdown } from "./botReconcile.js";

export function BotsWorkspace({
  service,
  chrome,
  active,
  drafts,
  onOpenExternal,
  onOpenSourceWatch,
}: {
  service: BotServices | undefined;
  chrome?: React.ReactNode;
  active: boolean;
  drafts: Map<string, string>;
  onOpenExternal?: (url: string) => Promise<void> | void;
  onOpenSourceWatch?: (botId: string, watchId: string) => void;
}) {
  const { t } = useI18n();
  const model = useBotsWorkspace(service, active);
  const [createOpen, setCreateOpen] = useState(false);
  const [gatewayDialogOpen, setGatewayDialogOpen] = useState(false);
  const [capsOpen, setCapsOpen] = useState(false);
  const [creatingTemplate, setCreatingTemplate] = useState(false);
  const [celebratingBotId, setCelebratingBotId] = useState<string | null>(null);
  const [dismissedExpiredByProvider, setDismissedExpiredByProvider] = useState<
    Partial<Record<PlatformConnectorProvider, string>>
  >({});
  const [focusWatchId, setFocusWatchId] = useState<string | null>(null);
  const [focusServiceProvider, setFocusServiceProvider] =
    useState<PlatformConnectorProvider | null>(null);
  const [rosterOpen, setRosterOpen] = useState(false);
  const prevComputerStateRef = useRef<{ botId: string; state: string } | null>(null);
  const [, bumpDraft] = useState(0);
  const chipsByKeyRef = useRef<Map<string, BotComposerChip[]>>(new Map());
  const draftVersionByKeyRef = useRef<Map<string, number>>(new Map());

  const selectedBot = model.selectedBot;

  useEffect(() => {
    if (!active) {
      setRosterOpen(false);
      setCapsOpen(false);
    }
  }, [active]);

  // 连接器状态恢复为已连接时，自动清除该服务此前的过期提示忽略标记，确保下次再次过期仍可提醒。
  useEffect(() => {
    setDismissedExpiredByProvider((prev) => {
      let changed = false;
      const next: Partial<Record<PlatformConnectorProvider, string>> = { ...prev };
      for (const provider of Object.keys(prev) as PlatformConnectorProvider[]) {
        if (model.connectors[provider]?.status === "connected") {
          delete next[provider];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [model.connectors]);

  // 当当前 Bot 从忙碌态平稳转为就绪且无待审批时，短暂展示完成笑眼（3 秒后自动复位）。
  useEffect(() => {
    const botId = selectedBot?.id ?? "";
    const state = selectedBot?.computerState ?? "";
    const prev = prevComputerStateRef.current;
    prevComputerStateRef.current = botId ? { botId, state } : null;
    if (
      botId &&
      prev &&
      prev.botId === botId &&
      (prev.state === "working" || prev.state === "waking") &&
      state === "ready" &&
      (selectedBot?.pendingApprovalCount ?? 0) === 0
    ) {
      setCelebratingBotId(botId);
      const timer = window.setTimeout(() => {
        setCelebratingBotId((cur) => (cur === botId ? null : cur));
      }, 3000);
      return () => window.clearTimeout(timer);
    }
    if (prev && prev.botId !== botId) {
      setCelebratingBotId(null);
      setCapsOpen(false);
      setFocusWatchId(null);
    }
  }, [selectedBot?.id, selectedBot?.computerState, selectedBot?.pendingApprovalCount]);

  const openInspectorFromCaps = (tab: "computer" | "overview" | "routines", watchId?: string) => {
    setCapsOpen(false);
    setFocusWatchId(watchId ?? null);
    model.openInspector(tab);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const target = document.querySelector<HTMLElement>(
          '[data-testid="bot-inspector-pane"] [role="tab"][aria-selected="true"], [data-testid="bot-inspector-pane"]',
        );
        target?.focus();
      });
    }
  };
  // 按（Gateway 地址 + 当前用户 ID + Bot ID）隔离输入框草稿与附加标签，切换账号或切换 Bot 绝不串台。
  const accountScopeKey = `${model.gatewayStatus?.gatewayUrl ?? ""}::${model.user?.id ?? ""}`;
  const draftKey = selectedBot ? `${accountScopeKey}::${selectedBot.id}` : "";
  const draft = draftKey ? (drafts.get(draftKey) ?? "") : "";
  const draftVersion = draftKey ? (draftVersionByKeyRef.current.get(draftKey) ?? 0) : 0;
  const chips = draftKey ? (chipsByKeyRef.current.get(draftKey) ?? []) : [];

  const bumpDraftKeyVersion = (key: string) => {
    draftVersionByKeyRef.current.set(key, (draftVersionByKeyRef.current.get(key) ?? 0) + 1);
  };

  const setDraftForKey = (key: string, nextText: string) => {
    if (!key) return;
    if (nextText) drafts.set(key, nextText);
    else drafts.delete(key);
    bumpDraftKeyVersion(key);
    bumpDraft((rev) => rev + 1);
  };

  const appendDraftForKey = (key: string, snippet: string) => {
    if (!key || !snippet) return;
    const existing = drafts.get(key) ?? "";
    const next = existing.trim() ? `${existing.trimEnd()}\n\n${snippet}` : snippet;
    setDraftForKey(key, next);
  };

  const setChipsForKey = (key: string, nextChips: BotComposerChip[]) => {
    if (!key) return;
    if (nextChips.length > 0) chipsByKeyRef.current.set(key, nextChips);
    else chipsByKeyRef.current.delete(key);
    bumpDraftKeyVersion(key);
    bumpDraft((rev) => rev + 1);
  };

  const openCreateDialog = () => {
    setRosterOpen(false);
    setCreateOpen(true);
    void model.loadUserDevices();
  };

  const handleSelectBot = (botId: string) => {
    setRosterOpen(false);
    model.selectBot(botId);
  };

  // 当一条此前未知状态的发送经权威历史/WS 确认为已送达时，若输入框仍保留该原草稿，自动清空避免重复发送。
  useEffect(() => {
    const confirmed = model.lastConfirmedSubmission;
    if (!confirmed) return;
    const confirmedKey = `${accountScopeKey}::${confirmed.botId}`;
    const currentDraft = drafts.get(confirmedKey) ?? "";
    const currentChips = chipsByKeyRef.current.get(confirmedKey) ?? [];
    const composed = [
      ...currentChips.map((c) => c.content.trim()).filter(Boolean),
      currentDraft.trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
    if (composed === confirmed.content) {
      drafts.delete(confirmedKey);
      chipsByKeyRef.current.delete(confirmedKey);
      draftVersionByKeyRef.current.set(
        confirmedKey,
        (draftVersionByKeyRef.current.get(confirmedKey) ?? 0) + 1,
      );
      bumpDraft((rev) => rev + 1);
    }
  }, [accountScopeKey, drafts, model.lastConfirmedSubmission]);

  const grantedDevices = useMemo(
    () =>
      selectedBot ? (model.botDevicesByBot[selectedBot.id] ?? []).filter((g) => g.granted) : [],
    [model.botDevicesByBot, selectedBot],
  );

  const handleQuickTemplate = async (tpl: QuickBotTemplate) => {
    if (creatingTemplate) return;
    setCreatingTemplate(true);
    try {
      await model.createBot({
        name: tpl.title,
        avatarShape: tpl.shape,
        avatarColor: tpl.color,
        tagline: tpl.subtitle,
        autoGreet: true,
      });
    } finally {
      setCreatingTemplate(false);
    }
  };

  const isSending = selectedBot ? Boolean(model.sendingByBot[selectedBot.id]) : false;
  const activeUnknown = selectedBot ? (model.unknownByBot[selectedBot.id] ?? null) : null;
  const blockedByUnknown = Boolean(activeUnknown && !activeUnknown.verifiedAbsent);

  const headerMood: BotMascotMood = !selectedBot
    ? "idle"
    : selectedBot.pendingApprovalCount > 0
      ? "pending"
      : selectedBot.computerState === "working" || selectedBot.computerState === "waking"
        ? "working"
        : celebratingBotId === selectedBot.id
          ? "done"
          : selectedBot.computerState === "idle" && selectedBot.activeRoutineCount === 0
            ? "sleep"
            : "idle";

  const showChat =
    model.available && model.signedIn && selectedBot !== null && model.activeView === "chat";
  const backToChat = () => {
    if (selectedBot) handleSelectBot(selectedBot.id);
    else if (model.bots[0]) handleSelectBot(model.bots[0].id);
    else model.setActiveView("chat");
  };
  const openInbox = () => {
    setRosterOpen(false);
    model.setActiveView("inbox");
    void model.refreshPendingApprovals(false);
  };
  const unread = model.bots.reduce(
    (sum, bot) => (bot.id === selectedBot?.id ? sum : sum + bot.unreadCount),
    0,
  );
  // 只有独立嵌入页由原生父窗口接管导航。登录后仍需保留 Bot 切换和收件箱。
  const embedded = !!onOpenSourceWatch;
  const botNavigation = (
    <>
      {!embedded && chrome && <div className="bot-workspace-chrome">{chrome}</div>}
      <div className="bot-header-identity">
        {model.activeView !== "chat" && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("bots.inbox.backToChat")}
            title={t("bots.inbox.backToChat")}
            onClick={backToChat}
            data-testid="bot-back-chat"
          >
            <ChevronLeft size={16} />
          </Button>
        )}
        {model.available && (model.statusReady || model.gatewayStatus) ? (
          <Popover open={active && rosterOpen} onOpenChange={setRosterOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="lg"
                  className="min-w-0 shrink gap-2"
                  title={
                    selectedBot
                      ? t("bots.switchBot", { name: selectedBot.name })
                      : t("bots.navigation.label")
                  }
                  data-testid="bot-roster-trigger"
                  aria-label={
                    selectedBot
                      ? t("bots.switchBot", { name: selectedBot.name })
                      : t("bots.navigation.label")
                  }
                >
                  {selectedBot && (
                    <BotMascot
                      shape={selectedBot.avatarShape}
                      color={selectedBot.avatarColor}
                      size={28}
                      animated={headerMood === "working"}
                      mood={headerMood}
                    />
                  )}
                  <span className="bot-header-name" data-testid="bot-active-name">
                    {selectedBot?.name ?? t("bots.title")}
                  </span>
                  <ChevronDown size={14} aria-hidden="true" />
                  {unread > 0 && (
                    <span className="bot-sidebar-count is-info">
                      {t("bots.unreadCount", { count: unread })}
                    </span>
                  )}
                </Button>
              }
            />
            <PopoverContent variant="flush" align="start" aria-label={t("bots.navigation.label")}>
              <BotRoster
                key={selectedBot?.id}
                signedIn={model.signedIn}
                statusReady={model.statusReady}
                botsReady={model.botsReady}
                user={model.user}
                gatewayStatus={model.gatewayStatus}
                connectorDescriptors={model.connectorDescriptors}
                connectors={model.connectors}
                bots={model.bots}
                pendingApprovalTotal={model.totalPendingApprovals}
                selectedBotId={selectedBot?.id ?? null}
                activeView={model.activeView}
                onSelectBot={handleSelectBot}
                onOpenInbox={openInbox}
                onCreate={openCreateDialog}
                onOpenServices={() => {
                  setRosterOpen(false);
                  model.setActiveView("services");
                }}
                onOpenAccount={() => {
                  setRosterOpen(false);
                  model.setActiveView("account");
                }}
                onReconnectStream={() => void model.reconnectStream()}
              />
            </PopoverContent>
          </Popover>
        ) : (
          <span className="bot-header-name">{t("bots.title")}</span>
        )}
        {showChat &&
          selectedBot &&
          (selectedBot.computerState === "error" || selectedBot.computerState === "waking") && (
            <Badge tone={selectedBot.computerState === "error" ? "danger" : "warning"}>
              {t(`bots.state.${selectedBot.computerState}`)}
            </Badge>
          )}
        {model.signedIn && model.activeView !== "inbox" && model.totalPendingApprovals > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="chip"
            data-testid="bot-header-inbox"
            onClick={openInbox}
            aria-label={t("bots.pendingCount", { count: model.totalPendingApprovals })}
          >
            <span className="bot-sidebar-inbox-dot is-hot" aria-hidden="true" />
            <span className="bot-header-inbox-label">{t("bots.inbox.navLabel")}</span>
            <span className="bot-sidebar-count is-warning">
              {model.totalPendingApprovals > 99 ? "99+" : model.totalPendingApprovals}
            </span>
          </Button>
        )}
      </div>
    </>
  );

  const renderMainStage = () => {
    if (!model.available) {
      return (
        <div className="bots-center-empty">
          <EmptyState
            icon={<Bot size={28} />}
            title={t("bots.title")}
            description={t("bots.unavailable")}
          />
        </div>
      );
    }

    if (model.activeView === "account") {
      return <BotAccountView model={model} />;
    }

    // 首次状态探测返回前不误显登录门禁，避免已登录用户切入 Bot 时闪一帧登录框。
    if (!model.statusReady && !model.gatewayStatus) {
      return (
        <div className="bots-center-empty" aria-busy="true">
          <DelayedVisible active>
            <Spinner />
          </DelayedVisible>
        </div>
      );
    }

    if (!model.signedIn) {
      return <BotAuthGate model={model} onOpenGatewayConfig={() => setGatewayDialogOpen(true)} />;
    }

    if (model.activeView === "services") {
      return (
        <BotServicesView
          model={model}
          focusProvider={focusServiceProvider}
          onClearFocusProvider={() => setFocusServiceProvider(null)}

          onSelectBot={handleSelectBot}
          onOpenExternal={onOpenExternal}
        />
      );
    }

    if (model.activeView === "inbox") {
      return (
        <BotApprovalInbox
          items={model.pendingApprovals}
          totalPending={model.totalPendingApprovals}
          hydrating={model.hydratingApprovals}
          resolvingApproval={model.resolvingApproval}
          hasAnyBot={model.bots.length > 0}

          onRefresh={() => void model.refreshPendingApprovals(true)}
          onSelectBot={handleSelectBot}
          onBackToChat={backToChat}
          onResolveApproval={(botId, approvalId, decision, note, scope, edited) =>
            void model.resolveApproval(botId, approvalId, decision, note, scope, edited)
          }
        />
      );
    }

    if (!selectedBot) {
      // 首次拉取 Bot 列表返回前不误显空列表模板页，避免切入时连闪。
      if (!model.botsReady && model.bots.length === 0) {
        return (
          <div className="bots-center-empty" aria-busy="true">
            <DelayedVisible active>
              <Spinner />
            </DelayedVisible>
          </div>
        );
      }
      return (
        <div className="bots-center-empty">
          <div className="bot-empty-templates-card">
            <div className="bot-auth-hero">
              <BotMascot shape="mint" color="#FF6B1A" size={56} interactive />
              <h2>{t("bots.emptyList")}</h2>
              <p className="bot-auth-subtitle">
                {model.bots.length === 0 ? t("bots.emptyListHint") : t("bots.selectPrompt")}
              </p>
            </div>
            <div className="bot-template-list">
              {model.quickTemplates.map((tpl) => (
                <Button
                  key={tpl.key}
                  type="button"
                  variant="surface"
                  size="auto"
                  align="start"
                  disabled={creatingTemplate}
                  className="w-full gap-3"
                  data-testid={`bot-empty-tpl-${tpl.key}`}
                  onClick={() => void handleQuickTemplate(tpl)}
                >
                  <BotMascot shape={tpl.shape} color={tpl.color} size={36} />
                  <div className="bot-template-copy">
                    <strong>{tpl.title}</strong>
                    <span>{tpl.subtitle}</span>
                  </div>
                  <ChevronRight size={15} />
                </Button>
              ))}
            </div>
            <div className="bot-auth-actions">
              <Button type="button" onClick={openCreateDialog} data-testid="bot-empty-create">
                <Plus size={15} />
                {t("bots.new")}
              </Button>
            </div>
          </div>
        </div>
      );
    }

    const computerLive =
      selectedBot.computerState === "ready" || selectedBot.computerState === "working";
    const primaryDevice = grantedDevices[0]?.device ?? null;
    const activeWatches = (model.activeWatchesByBot[selectedBot.id] ?? []).filter((w) => w.active);
    const activeRoutines = (model.routinesByBot[selectedBot.id] ?? []).filter(
      (r) => r.status !== "done" && r.status !== "cancelled",
    );
    const openThreads = (model.threadsByBot[selectedBot.id] ?? []).filter(
      (th) => th.status !== "closed",
    );
    const activeWatchCount = activeWatches.length;
    const activeRoutineCount = activeRoutines.length;
    const backgroundActivityCount = activeWatchCount + activeRoutineCount;
    const quietStatusLabel =
      backgroundActivityCount > 0
        ? t("bots.header.watchingCount", { count: backgroundActivityCount })
        : primaryDevice
          ? primaryDevice.name
          : t(`bots.state.${selectedBot.computerState}`);

    const streamPhase = model.gatewayStatus?.streamState.phase ?? "disconnected";
    const streamDisconnected = model.signedIn && streamPhase === "error";
    const expiredDismissKey = (provider: PlatformConnectorProvider) => {
      const st = model.connectors[provider];
      return `${accountScopeKey}::${st?.lastVerifiedAt ?? st?.connectedAt ?? 0}::${st?.lastError ?? "expired"}`;
    };
    const expiredDescriptor = model.connectorDescriptors.find(
      (desc) =>
        model.connectors[desc.provider]?.status === "expired" &&
        dismissedExpiredByProvider[desc.provider] !== expiredDismissKey(desc.provider),
    );
    const expiredService = expiredDescriptor
      ? {
          provider: expiredDescriptor.provider,
          label: expiredDescriptor.shortLabel || expiredDescriptor.title,
        }
      : null;

    const handleDraftFollowUp = (peerName: string, replied: boolean) => {
      appendDraftForKey(
        draftKey,
        replied ? `帮我拟一条回复给 ${peerName}：` : `帮我跟 ${peerName} 再沟通一下：`,
      );
    };

    return (
      <div className="bots-stage">
        <div className="bots-chat-column">
          <header className="bot-header workspace-header">
            {botNavigation}
            <div className="bot-header-actions">
              <Popover open={active && capsOpen} onOpenChange={setCapsOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-subtle"
                      size="chip"
                      aria-label={t("bots.header.capabilitiesLabel")}
                      data-testid="bot-header-caps"
                    >
                      <span
                        className={
                          selectedBot.computerState === "error"
                            ? "bot-cap-dot is-error"
                            : computerLive || backgroundActivityCount > 0
                              ? "bot-cap-dot is-ok"
                              : "bot-cap-dot"
                        }
                        aria-hidden="true"
                      />
                      <span className="bot-cap-device-name">{quietStatusLabel}</span>
                      <ChevronDown size={12} aria-hidden="true" />
                    </Button>
                  }
                />
                <PopoverContent align="end" side="bottom">
                  <div className="bot-header-popover">
                    {(activeRoutines.length > 0 ||
                      activeWatches.length > 0 ||
                      openThreads.length > 0) && (
                      <div className="bot-header-popover-group">
                        <PopoverTitle>{t("bots.header.watchingSection")}</PopoverTitle>
                        {activeRoutines.slice(0, 3).map((rt) => (
                          <Button
                            key={rt.id}
                            type="button"
                            variant="ghost"
                            size="sm"
                            align="start"
                            className="w-full min-w-0"
                            onClick={() => openInspectorFromCaps("routines")}
                          >
                            <span
                              className={
                                rt.phase === "blocked" || rt.status === "paused"
                                  ? "bot-cap-dot is-warn"
                                  : "bot-cap-dot is-ok"
                              }
                              aria-hidden="true"
                            />
                            <span className="bot-header-popover-label">{rt.title}</span>
                            <span className="bot-header-popover-meta">
                              {rt.phase === "blocked"
                                ? t("bots.state.error")
                                : t("bots.header.silentPatrol")}
                            </span>
                          </Button>
                        ))}
                        {openThreads.slice(0, 2).map((th) => (
                          <Button
                            key={th.id}
                            type="button"
                            variant="ghost"
                            size="sm"
                            align="start"
                            className="w-full min-w-0"
                            onClick={() => {
                              openInspectorFromCaps("routines", th.id);
                              onOpenSourceWatch?.(selectedBot.id, th.id);
                            }}
                          >
                            <span
                              className={
                                th.status === "replied"
                                  ? "bot-cap-dot is-ok"
                                  : "bot-cap-dot is-warn"
                              }
                              aria-hidden="true"
                            />
                            <span className="bot-header-popover-label">
                              {th.status === "replied"
                                ? `${th.peerName} 已回复`
                                : `等待 ${th.peerName} 回复`}
                            </span>
                            <span className="bot-header-popover-meta">
                              {t("bots.header.externalThread")}
                            </span>
                          </Button>
                        ))}
                        {activeWatches
                          .filter((w) => !isExternalThreadWatch(w, model.connectorDescriptors))
                          .slice(0, 2)
                          .map((w) => (
                            <Button
                              key={w.id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              align="start"
                              className="w-full min-w-0"
                              onClick={() => openInspectorFromCaps("routines", w.id)}
                            >
                              <span className="bot-cap-dot is-ok" aria-hidden="true" />
                              <span className="bot-header-popover-label">
                                {w.targetSummary || w.externalRefId}
                              </span>
                              <span className="bot-header-popover-meta">
                                {t("bots.header.silentWatch")}
                              </span>
                            </Button>
                          ))}
                      </div>
                    )}

                    <div className="bot-header-popover-group">
                      <PopoverTitle>{t("bots.header.envSection")}</PopoverTitle>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        align="start"
                        className="w-full min-w-0"
                        onClick={() => openInspectorFromCaps("computer")}
                        data-testid="bot-cap-cloud"
                      >
                        <Monitor size={13} />
                        <span className="bot-header-popover-label">
                          {t("bots.header.capCloud")}
                        </span>
                        <span className="bot-header-popover-meta">
                          {t(`bots.state.${selectedBot.computerState}`)}
                        </span>
                      </Button>
                      {model.connectorDescriptors
                        .filter((desc) => model.connectors[desc.provider]?.status === "connected")
                        .map((desc) => (
                          <Button
                            key={desc.provider}
                            type="button"
                            variant="ghost"
                            size="sm"
                            align="start"
                            className="w-full min-w-0"
                            onClick={() => openInspectorFromCaps("overview")}
                            data-testid={`bot-cap-${desc.provider}`}
                          >
                            <MessageSquare size={13} />
                            <span className="bot-header-popover-label">
                              {desc.shortLabel || desc.title}
                            </span>
                            <span className="bot-header-popover-meta">
                              {t("bots.header.capConnected")}
                            </span>
                          </Button>
                        ))}
                      {primaryDevice && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          align="start"
                          className="w-full min-w-0"
                          title={primaryDevice.name}
                          onClick={() => openInspectorFromCaps("overview")}
                          data-testid="bot-cap-device"
                        >
                          <Laptop size={13} />
                          <span className="bot-header-popover-label">
                            {grantedDevices.length > 1
                              ? t("bots.header.capDeviceCount", { count: grantedDevices.length })
                              : primaryDevice.name}
                          </span>
                          <span className="bot-header-popover-meta">
                            {primaryDevice.online
                              ? t("bots.header.capDeviceOnline")
                              : t("bots.header.capDeviceOffline")}
                          </span>
                        </Button>
                      )}
                    </div>
                  </div>
                </PopoverContent>
              </Popover>

              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("bots.chat.refreshMessages")}
                title={t("bots.chat.refreshMessages")}
                onClick={() => void model.syncBotChat(selectedBot.id)}
              >
                <RefreshCw size={15} />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                active={model.inspectorOpen}
                aria-label={t("bots.inspector.toggle")}
                title={t("bots.inspector.toggle")}
                aria-pressed={model.inspectorOpen}
                onClick={() => model.setInspectorOpen((open) => !open)}
                data-testid="bot-inspector-toggle"
              >
                <PanelRight size={16} />
              </Button>
            </div>
          </header>

          {model.error && (
            <FeedbackNotice
              tone="error"
              message={formatUserError(model.error).summary}
              onDismiss={model.clearError}
              dismissLabel={t("common.close")}
            />
          )}

          {model.notice && (
            <FeedbackNotice
              tone="info"
              message={model.notice}
              onDismiss={model.clearNotice}
              dismissLabel={t("common.close")}
            />
          )}

          <BotProgressStrip
            quietMode
            routines={model.routinesByBot[selectedBot.id] ?? []}
            threads={model.threadsByBot[selectedBot.id] ?? []}
            watches={model.activeWatchesByBot[selectedBot.id] ?? []}
            connectorDescriptors={model.connectorDescriptors}
            onCheckThread={async (tid) => {
              const res = await model.checkWatchNow(selectedBot.id, tid);
              return { ok: res.ok, foundReply: res.foundActivity, message: res.message };
            }}
            onCloseThread={(tid) => model.stopWatch(selectedBot.id, tid)}
            onCheckWatch={(wid) => model.checkWatchNow(selectedBot.id, wid)}
            onStopWatch={(wid) => model.stopWatch(selectedBot.id, wid)}
            onDraftFollowUp={handleDraftFollowUp}
            onOpenRoutinesTab={() => model.openInspector("routines")}
          />

          <BotMessages
            bot={selectedBot}
            messages={model.messagesByBot[selectedBot.id] ?? []}
            timelineStore={model.timelineStore}
            unknownSubmission={activeUnknown}
            reconciling={Boolean(model.reconcilingByBot[selectedBot.id])}
            resolvingApproval={model.resolvingApproval}
            answeringPrompt={model.answeringPrompt}
            streamDisconnected={streamDisconnected}
            expiredService={expiredService}
            steeredMsgIds={model.steeredClientMsgIds}
            onReconnectStream={() => void model.reconnectStream()}
            onReauthExpiredService={(provider) => {
              setFocusServiceProvider(provider as PlatformConnectorProvider);
              model.setActiveView("services");
            }}
            onDismissExpiredService={(provider) => {
              const p = provider as PlatformConnectorProvider;
              const key = expiredDismissKey(p);
              setDismissedExpiredByProvider((prev) => ({ ...prev, [p]: key }));
            }}
            onStarterPrompt={(text) => void model.sendMessage(selectedBot.id, text)}
            onRefreshMessages={() => void model.syncBotChat(selectedBot.id)}
            onRecoverUnknown={() => {
              const recovered = model.recoverUnknownSubmission(selectedBot.id);
              if (recovered) setDraftForKey(draftKey, recovered);
            }}
            onDismissUnknown={() => model.dismissUnknownSubmission(selectedBot.id)}
            onQuote={(text) => {
              const snippet = stripMarkdown(text).split("\n")[0]?.slice(0, 80) ?? "";
              if (snippet) appendDraftForKey(draftKey, `> ${snippet}`);
            }}
            onSendReply={(text) => model.sendMessage(selectedBot.id, text)}
            onOpenExternal={onOpenExternal}
            onResolveApproval={(approvalId, decision, note, scope, edited) =>
              void model.resolveApproval(selectedBot.id, approvalId, decision, note, scope, edited)
            }
            onAnswerPrompt={(promptId, opts) =>
              void model.answerPrompt(selectedBot.id, promptId, opts)
            }
            onOpenInspectorTab={(tab) => model.openInspector(tab)}
          />

          <BotComposer
            key={draftKey}
            botId={selectedBot.id}
            botName={selectedBot.name}
            timelineStore={model.timelineStore}
            draft={draft}
            draftVersion={draftVersion}
            onDraftChange={(next) => setDraftForKey(draftKey, next)}
            chips={chips}
            onChipsChange={(next) => setChipsForKey(draftKey, next)}
            busy={isSending}
            waking={selectedBot.computerState === "waking"}
            blockedByUnknown={blockedByUnknown}
            grantedDevices={grantedDevices}
            onSend={(text) => model.sendMessage(selectedBot.id, text)}
            onInterrupt={() => void model.interruptBot(selectedBot.id)}
            onUploadAttachment={(params) => model.uploadAttachment(selectedBot.id, params)}
          />
        </div>

        {model.inspectorOpen && (
          <BotInspectorPane
            bot={selectedBot}
            model={model}
            tab={model.inspectorTab}
            focusWatchId={focusWatchId}
            onTabChange={(nextTab) => {
              setFocusWatchId(null);
              model.setInspectorTab(nextTab);
            }}
            onDraftFollowUp={handleDraftFollowUp}
            onOpenWatch={
              onOpenSourceWatch
                ? (watchId) => onOpenSourceWatch(selectedBot.id, watchId)
                : undefined
            }
            onOpenServices={() => {
              model.setActiveView("services");
            }}
            onClose={() => {
              setFocusWatchId(null);
              model.setInspectorOpen(false);
            }}
          />
        )}
      </div>
    );
  };

  return (
    <div className="bots-workspace-root" data-testid="bots-workspace" hidden={!active}>
      <main className="bots-main">
        {!showChat && (!embedded || model.signedIn || model.activeView === "account") && (
          <header className="bot-header workspace-header">{botNavigation}</header>
        )}
        {renderMainStage()}
      </main>

      <CreateBotDialog
        open={active && createOpen}
        initialCount={model.bots.length}
        connectorDescriptors={model.connectorDescriptors}
        connectors={model.connectors}
        quickTemplates={model.quickTemplates}
        userDevices={model.userDevices}
        devicesLoadState={model.userDevicesLoadState}
        onReloadDevices={() => void model.loadUserDevices()}
        onOpenChange={setCreateOpen}
        onCreate={model.createBot}
        onGrantDevice={(botId, deviceId) =>
          model.grantBotDeviceDetailed(botId, deviceId, "workspace-write", "")
        }
        onVerifyDeviceGrants={(botId) => model.loadBotDevices(botId)}
        onEnterCreatedBot={(botId) => handleSelectBot(botId)}
      />

      <GatewayConfigDialog
        open={active && gatewayDialogOpen}
        initialUrl={model.gatewayStatus?.gatewayUrl ?? ""}
        hasApiToken={Boolean(model.gatewayStatus?.hasApiToken)}
        onOpenChange={setGatewayDialogOpen}
        onSave={model.configureGateway}
        onProbe={model.probeGateway}
      />
    </div>
  );
}
