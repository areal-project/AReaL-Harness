import { botStatusText } from "./botUserCopy.js";
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@areal/ui-web";
import { SettingsGroupCard, SettingsRow } from "@areal/harness-ui/compositions";
import React, { useEffect, useState } from "react";
import {
  BookOpen,
  Check,
  Clock,
  Copy,
  FileText,
  Laptop,
  Pause,
  Pencil,
  Play,
  Power,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { MessageResponse } from "../components/ai-elements/message.js";
import { useI18n, type Translate } from "../i18n/IntlProvider.js";
import { useTransientValue } from "../lib/useTransientFlag.js";
import { BotColorSwatch, BotMascot } from "./BotMascot.js";
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  formatNextRunTime,
  formatRelativeTime,
  isExternalThreadWatch,
  type AvatarShape,
  type BotArtifact,
  type BotInspectorTab,
  type BotItem,
  type BotMemoryItem,
  type BotRoutine,
  type DeviceSandboxMode,
  type PlatformConnectorProvider,
} from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

function routineKindLabel(kind: BotRoutine["kind"], t: Translate): string {
  switch (kind) {
    case "async_once":
      return t("bots.inspectorExtra.routineKindAsync");
    case "followup_at":
      return t("bots.inspectorExtra.routineKindFollowUp");
    case "recurring":
      return t("bots.inspectorExtra.routineKindRecurring");
    default:
      return t("bots.inspectorExtra.routineKindBackground");
  }
}

function routineStatusBadge(status: BotRoutine["status"], t: Translate) {
  switch (status) {
    case "running":
      return { tone: "info" as const, label: t("bots.inspectorExtra.routineStatusRunning") };
    case "waiting_external":
      return {
        tone: "warning" as const,
        label: t("bots.inspectorExtra.routineStatusWaitingExternal"),
      };
    case "active":
      return { tone: "success" as const, label: t("bots.inspectorExtra.routineStatusActive") };
    case "paused":
      return { tone: "neutral" as const, label: t("bots.inspectorExtra.routineStatusPaused") };
    case "done":
      return { tone: "success" as const, label: t("bots.inspectorExtra.routineStatusDone") };
    default:
      return { tone: "neutral" as const, label: status };
  }
}

function guardrailSummary(rt: BotRoutine, t: Translate): string {
  const parts: string[] = [];
  if (rt.maxRunsPerDay && rt.maxRunsPerDay > 0) {
    parts.push(
      t("bots.inspectorExtra.guardrailRunsToday", {
        count: rt.runsToday ?? 0,
        max: rt.maxRunsPerDay,
      }),
    );
  }
  if (rt.cooldownSec && rt.cooldownSec > 0) {
    const mins = Math.round(rt.cooldownSec / 60);
    parts.push(
      mins >= 60
        ? t("bots.inspectorExtra.guardrailCooldownHours", { hours: Math.round(mins / 60) })
        : t("bots.inspectorExtra.guardrailCooldownMinutes", { minutes: mins }),
    );
  }
  if (rt.trustScope) parts.push(t("bots.inspectorExtra.guardrailTrusted"));
  return parts.join(" · ");
}

export function BotInspectorPane({
  bot,
  model,
  tab,
  focusWatchId,
  onTabChange,
  onDraftFollowUp,
  onOpenWatch,
  onOpenServices,
  onClose,
}: {
  bot: BotItem;
  model: BotsWorkspaceModel;
  tab: BotInspectorTab;
  focusWatchId?: string | null;
  onTabChange: (tab: BotInspectorTab) => void;
  onDraftFollowUp?: (peerName: string, replied: boolean) => void;
  onOpenWatch?: (watchId: string) => void;
  onOpenServices?: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(bot.name);
  const [editShape, setEditShape] = useState<AvatarShape>(bot.avatarShape);
  const [editColor, setEditColor] = useState(bot.avatarColor);
  const [savingEdit, setSavingEdit] = useState(false);

  const [deleteBotOpen, setDeleteBotOpen] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);
  const [pendingDeleteRoutine, setPendingDeleteRoutine] = useState<BotRoutine | null>(null);
  const [pendingDeleteMemory, setPendingDeleteMemory] = useState<BotMemoryItem | null>(null);

  const [previewArtifact, setPreviewArtifact] = useState<BotArtifact | null>(null);
  const { value: copiedKey, trigger: markCopied } = useTransientValue<string>(1500);
  const [dtBusy, setDtBusy] = useState(false);
  const [busyWatchId, setBusyWatchId] = useState<string | null>(null);
  const [watchFeedbackById, setWatchFeedbackById] = useState<
    Record<string, { tone: "info" | "error"; text: string }>
  >({});

  useEffect(() => {
    setEditing(false);
    setEditName(bot.name);
    setEditShape(bot.avatarShape);
    setEditColor(bot.avatarColor);
  }, [bot.id, bot.name, bot.avatarShape, bot.avatarColor]);

  useEffect(() => {
    if (tab !== "routines" || !focusWatchId || typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(
        `[data-testid="inspector-watch-${focusWatchId}"]`,
      );
      target?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusWatchId, tab]);

  const routines = model.routinesByBot[bot.id] ?? [];
  const openThreads = (model.threadsByBot[bot.id] ?? []).filter((th) => th.status !== "closed");
  const externalWatches = (model.activeWatchesByBot[bot.id] ?? []).filter(
    (w) => w.active && !isExternalThreadWatch(w, model.connectorDescriptors),
  );
  const trustedRoutines = routines.filter((r) => Boolean(r.trustScope));
  const library = model.libraryByBot[bot.id];
  const computer = model.computerByBot[bot.id];
  const deviceGrants = model.botDevicesByBot[bot.id] ?? [];
  const deviceJobs = model.deviceJobsByBot[bot.id] ?? [];

  const handleToggleConnectorScope = async (provider: PlatformConnectorProvider, scope: string) => {
    const st = model.connectors?.[provider];
    if (dtBusy || st?.status !== "connected") return;
    setDtBusy(true);
    const cur = st.scopes ?? [];
    const next = cur.includes(scope) ? cur.filter((x) => x !== scope) : [...cur, scope];
    await model.updateConnectorScopes(provider, next);
    setDtBusy(false);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editName.trim() || savingEdit) return;
    setSavingEdit(true);
    const updated = await model.updateBot(bot.id, {
      name: editName.trim(),
      avatarShape: editShape,
      avatarColor: editColor,
    });
    setSavingEdit(false);
    if (updated) setEditing(false);
  };

  const handleOpenArtifact = async (art: BotArtifact) => {
    const full = await model.loadArtifact(bot.id, art.id);
    setPreviewArtifact(full ?? art);
  };

  const copyContent = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => markCopied(key));
  };

  return (
    <aside className="bot-inspector-pane" data-testid="bot-inspector-pane" tabIndex={-1}>
      <header className="bot-inspector-header">
        <Tabs value={tab} onValueChange={(v) => onTabChange(v as BotInspectorTab)}>
          <TabsList variant="line" aria-label={t("bots.inspector.toggle")}>
            <TabsTrigger value="overview" data-testid="inspector-tab-overview">
              {t("bots.inspector.overview")}
            </TabsTrigger>
            <TabsTrigger value="computer" data-testid="inspector-tab-computer">
              {t("bots.inspector.computer")}
            </TabsTrigger>
            <TabsTrigger value="routines" data-testid="inspector-tab-routines">
              {t("bots.inspector.routines")}
            </TabsTrigger>
            <TabsTrigger value="library" data-testid="inspector-tab-library">
              {t("bots.inspector.library")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <X size={15} />
        </Button>
      </header>

      <div className="bot-inspector-body scrollbar-on-hover">
        {tab === "overview" && (
          <div className="bot-inspector-section-stack">
            <div className={editing ? "bot-overview-hero is-editing" : "bot-overview-hero"}>
              {!editing ? (
                <div className="bot-overview-hero-row">
                  <BotMascot
                    shape={bot.avatarShape}
                    color={bot.avatarColor}
                    size={42}
                    interactive
                  />
                  <div className="bot-overview-hero-copy">
                    <h3>{bot.name}</h3>
                    {bot.tagline && <p className="bot-overview-tagline">{bot.tagline}</p>}
                  </div>
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="icon-sm"
                    aria-label={t("bots.inspector.editProfile")}
                    title={t("bots.inspector.editProfile")}
                    onClick={() => setEditing(true)}
                    data-testid="bot-overview-edit-btn"
                  >
                    <Pencil size={14} />
                  </Button>
                </div>
              ) : (
                <>
                  <BotMascot shape={editShape} color={editColor} size={56} interactive />
                  <form className="bot-form-stack w-full" onSubmit={(e) => void handleSaveEdit(e)}>
                    <label className="bot-field">
                      <span className="bot-field-label">{t("bots.inspectorExtra.fieldName")}</span>
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        data-testid="bot-edit-name-input"
                      />
                    </label>
                    <div className="bot-field">
                      <span className="bot-field-label">{t("bots.create.shapeLabel")}</span>
                      <div className="bot-shape-grid">
                        {AVATAR_SHAPES.map((sh) => (
                          <Button
                            key={sh}
                            type="button"
                            variant="ghost"
                            size="icon"
                            active={editShape === sh}
                            aria-label={sh}
                            aria-pressed={editShape === sh}
                            onClick={() => setEditShape(sh)}
                          >
                            <BotMascot shape={sh} color={editColor} size={22} />
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="bot-field">
                      <span className="bot-field-label">{t("bots.create.colorLabel")}</span>
                      <div className="bot-color-grid">
                        {AVATAR_COLORS.map((col) => (
                          <Button
                            key={col}
                            type="button"
                            variant="ghost"
                            size="icon"
                            active={editColor === col}
                            aria-label={col}
                            aria-pressed={editColor === col}
                            onClick={() => setEditColor(col)}
                          >
                            <BotColorSwatch color={col} selected={editColor === col} size={18} />
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="bot-form-row-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        shape="pill"
                        onClick={() => setEditing(false)}
                      >
                        {t("bots.inspectorExtra.discardChanges")}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        shape="pill"
                        disabled={savingEdit || !editName.trim()}
                        data-testid="bot-edit-save-btn"
                      >
                        {savingEdit
                          ? t("bots.inspectorExtra.savingProfile")
                          : t("bots.inspectorExtra.saveProfile")}
                      </Button>
                    </div>
                  </form>
                </>
              )}
            </div>

            <div className="bot-inspector-section-group" data-testid="bot-boundaries-card">
              <div className="bot-inspector-card-head bot-boundaries-head">
                <strong>{t("bots.inspector.boundariesTitle")}</strong>
                {onOpenServices && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={onOpenServices}
                    data-testid="bot-boundaries-open-services"
                  >
                    {t("bots.inspectorExtra.manageServices")}
                  </Button>
                )}
              </div>
              <SettingsGroupCard density="compact">
                {model.connectorDescriptors.map((desc) => {
                  const st = model.connectors?.[desc.provider];
                  const status = st?.status ?? "disconnected";
                  const badgeTone =
                    status === "connected"
                      ? "success"
                      : status === "pending_auth" || status === "expired"
                        ? "warning"
                        : "neutral";
                  const badgeLabel =
                    status === "connected"
                      ? t("bots.inspectorExtra.connectorConnected")
                      : status === "pending_auth"
                        ? t("bots.inspectorExtra.connectorPendingAuth")
                        : status === "expired"
                          ? t("bots.inspectorExtra.connectorExpired")
                          : t("bots.inspectorExtra.connectorDisconnected");
                  return (
                    <React.Fragment key={desc.provider}>
                      <SettingsRow
                        label={
                          <span className="bot-grant-title">
                            <span>{desc.title}</span>
                            <Badge tone="neutral" size="sm">
                              {t("bots.inspectorExtra.scopeAccount")}
                            </Badge>
                          </span>
                        }
                        description={
                          status === "connected"
                            ? st?.accountName ||
                              st?.tokenHint ||
                              desc.connectedDescription ||
                              t("bots.inspector.connectorConnectedFallback")
                            : desc.disconnectedDescription ||
                              t("bots.inspector.connectorDisconnectedFallback")
                        }
                        control={<Badge tone={badgeTone}>{badgeLabel}</Badge>}
                      />
                      {status === "connected" &&
                        (desc.scopeOptions ?? []).map((opt) => (
                          <SettingsRow
                            key={`${desc.provider}:${opt.key}`}
                            label={
                              <span className="bot-grant-title">
                                <span>{opt.label}</span>
                                <Badge tone="neutral" size="sm">
                                  {t("bots.inspectorExtra.scopeAccount")}
                                </Badge>
                              </span>
                            }
                            description={
                              opt.description ||
                              t("bots.inspectorExtra.connectorScopeFallback", { title: desc.title })
                            }
                            control={
                              <Switch
                                checked={(st?.scopes ?? []).includes(opt.key)}
                                disabled={dtBusy}
                                aria-label={opt.label}
                                onCheckedChange={() =>
                                  void handleToggleConnectorScope(desc.provider, opt.key)
                                }
                              />
                            }
                          />
                        ))}
                    </React.Fragment>
                  );
                })}
                <SettingsRow
                  label={
                    <span className="bot-grant-title">
                      <span>{t("bots.inspectorExtra.trustedRoutinesTitle")}</span>
                      <Badge tone="neutral" size="sm">
                        {t("bots.inspectorExtra.scopeRoutine")}
                      </Badge>
                    </span>
                  }
                  description={
                    trustedRoutines.length > 0
                      ? trustedRoutines.map((r) => r.title).join("、")
                      : t("bots.inspectorExtra.trustedRoutinesEmpty")
                  }
                  control={
                    <Badge tone={trustedRoutines.length > 0 ? "info" : "neutral"}>
                      {t("bots.inspectorExtra.itemCount", { count: trustedRoutines.length })}
                    </Badge>
                  }
                />
              </SettingsGroupCard>
            </div>

            <div className="bot-inspector-card">
              <div className="bot-inspector-card-head">
                <Laptop size={15} />
                <strong>{t("bots.inspectorExtra.authorizedComputers")}</strong>
                <Badge tone="neutral" size="sm">
                  {t("bots.inspectorExtra.scopeBot")}
                </Badge>
              </div>
              {deviceGrants.length === 0 ? (
                <p className="bot-row-sub">{t("bots.inspectorExtra.noComputersHint")}</p>
              ) : (
                <div className="bot-grant-list">
                  {deviceGrants.map((grant) => (
                    <div key={grant.device.id} className="bot-grant-item">
                      <div className="bot-toggle-row">
                        <div className="bot-grant-title">
                          <strong>{grant.device.name}</strong>
                          <Badge tone={grant.device.online ? "success" : "neutral"}>
                            {grant.device.online
                              ? t("bots.header.capDeviceOnline")
                              : t("bots.header.capDeviceOffline")}
                          </Badge>
                        </div>
                        <Switch
                          checked={grant.granted}
                          aria-label={t("bots.inspectorExtra.grantDeviceAria", {
                            name: grant.device.name,
                          })}
                          onCheckedChange={(checked) => {
                            if (checked) {
                              void model.grantBotDevice(
                                bot.id,
                                grant.device.id,
                                grant.sandboxMode || "workspace-write",
                                grant.defaultProject || "",
                              );
                            } else {
                              void model.revokeBotDevice(bot.id, grant.device.id);
                            }
                          }}
                        />
                      </div>
                      {grant.granted && (
                        <div className="bot-grant-controls">
                          <Select
                            value={grant.sandboxMode}
                            onValueChange={(nextMode) =>
                              void model.grantBotDevice(
                                bot.id,
                                grant.device.id,
                                nextMode as DeviceSandboxMode,
                                grant.defaultProject || "",
                              )
                            }
                          >
                            <SelectTrigger aria-label={t("bots.inspectorExtra.permissionLevel")}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="read-only">
                                {t("bots.inspectorExtra.sandboxReadOnly")}
                              </SelectItem>
                              <SelectItem value="workspace-write">
                                {t("bots.inspectorExtra.sandboxWorkspaceWrite")}
                              </SelectItem>
                              <SelectItem value="danger-full-access">
                                {t("bots.inspectorExtra.sandboxFullAccess")}
                              </SelectItem>
                            </SelectContent>
                          </Select>
                          {grant.device.projects.length > 0 && (
                            <Select
                              value={grant.defaultProject || "__none__"}
                              onValueChange={(val) =>
                                void model.grantBotDevice(
                                  bot.id,
                                  grant.device.id,
                                  grant.sandboxMode,
                                  val === "__none__" || !val ? "" : val,
                                )
                              }
                            >
                              <SelectTrigger aria-label={t("bots.inspectorExtra.defaultProject")}>
                                <SelectValue
                                  placeholder={t("bots.inspectorExtra.defaultProjectPlaceholder")}
                                />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__none__">
                                  {t("bots.inspectorExtra.noDefaultProject")}
                                </SelectItem>
                                {grant.device.projects.map((p) => (
                                  <SelectItem key={p.path} value={p.path}>
                                    {p.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <SettingsGroupCard density="compact">
              <SettingsRow
                label={t("bots.inspectorExtra.notificationsLabel")}
                description={t("bots.inspectorExtra.notificationsDesc")}
                control={
                  <Switch
                    checked={bot.notificationsEnabled}
                    aria-label={t("bots.inspectorExtra.notificationsLabel")}
                    onCheckedChange={(checked) =>
                      void model.updateBot(bot.id, { notificationsEnabled: checked })
                    }
                  />
                }
              />
            </SettingsGroupCard>

            <div className="bot-inspector-danger-zone">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => setDeleteBotOpen(true)}
                data-testid="bot-delete-trigger"
              >
                <Trash2 size={14} />
                {t("bots.delete.confirm")}
              </Button>
            </div>
          </div>
        )}

        {tab === "routines" && (
          <div className="bot-inspector-section-stack" data-testid="inspector-routines-panel">
            <div className="bot-inspector-toolbar">
              <span>
                {t("bots.inspectorExtra.routineCount", {
                  count: routines.length + openThreads.length + externalWatches.length,
                })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  void model.loadRoutines(bot.id);
                  void model.loadBotToolOps(bot.id);
                }}
              >
                <RefreshCw size={13} />
                {t("bots.inspectorExtra.refresh")}
              </Button>
            </div>

            {(openThreads.length > 0 || externalWatches.length > 0) && (
              <div className="bot-inspector-section-group" data-testid="inspector-watches-section">
                <div className="bot-inspector-sec-label">
                  <span>
                    {t("bots.inspector.watchesSection", {
                      count: openThreads.length + externalWatches.length,
                    })}
                  </span>
                </div>
                {openThreads.map((th) => {
                  const fb = watchFeedbackById[th.id];
                  const busyThis = busyWatchId === th.id;
                  return (
                    <div
                      key={th.id}
                      className={
                        focusWatchId === th.id
                          ? "bot-inspector-card is-focused"
                          : "bot-inspector-card"
                      }
                      data-testid={`inspector-watch-${th.id}`}
                    >
                      <div className="bot-routine-head">
                        <strong>
                          {th.status === "replied"
                            ? t("bots.inspectorExtra.peerReplied", { name: th.peerName })
                            : t("bots.inspectorExtra.waitingPeerReply", { name: th.peerName })}
                        </strong>
                        <div className="bot-routine-badges">
                          <Badge tone="neutral">{t("bots.header.externalThread")}</Badge>
                          <Badge tone={th.status === "replied" ? "success" : "warning"}>
                            {th.status === "replied"
                              ? t("bots.inspector.watchReplied")
                              : t("bots.inspector.watchListening")}
                          </Badge>
                        </div>
                      </div>
                      {(th.replySummary || th.purpose) && (
                        <p className="bot-row-sub">{th.replySummary || th.purpose}</p>
                      )}
                      {fb && (
                        <p
                          className={
                            fb.tone === "error"
                              ? "bot-watch-feedback is-error"
                              : "bot-watch-feedback"
                          }
                          role={fb.tone === "error" ? "alert" : "status"}
                        >
                          {fb.text}
                        </p>
                      )}
                      <div className="bot-routine-actions">
                        {onOpenWatch && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onOpenWatch(th.id)}
                            data-testid={`inspector-watch-open-${th.id}`}
                          >
                            {t("settings.scoped.openInChat")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyThis}
                          onClick={async () => {
                            setBusyWatchId(th.id);
                            try {
                              const res = await model.checkWatchNow(bot.id, th.id);
                              setWatchFeedbackById((prev) => ({
                                ...prev,
                                [th.id]: {
                                  tone: res.ok ? "info" : "error",
                                  text:
                                    res.message ||
                                    (res.ok
                                      ? t("bots.inspectorExtra.watchChecked")
                                      : t("bots.inspectorExtra.watchCheckFailed")),
                                },
                              }));
                            } finally {
                              setBusyWatchId(null);
                            }
                          }}
                          data-testid={`inspector-watch-check-${th.id}`}
                        >
                          <RefreshCw size={12} />
                          {t("bots.inspector.checkNow")}
                        </Button>
                        {onDraftFollowUp && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => onDraftFollowUp(th.peerName, th.status === "replied")}
                            data-testid={`inspector-watch-draft-${th.id}`}
                          >
                            {th.status === "replied"
                              ? t("bots.inspector.draftReply")
                              : t("bots.inspector.draftFollowUp")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busyThis}
                          onClick={async () => {
                            setBusyWatchId(th.id);
                            try {
                              const res = await model.stopWatch(bot.id, th.id);
                              if (!res.ok) {
                                setWatchFeedbackById((prev) => ({
                                  ...prev,
                                  [th.id]: {
                                    tone: "error",
                                    text: res.submissionUnknown
                                      ? t("bots.inspectorExtra.watchStopUnknown")
                                      : res.error || t("bots.inspectorExtra.watchStopFailed"),
                                  },
                                }));
                              }
                            } finally {
                              setBusyWatchId(null);
                            }
                          }}
                          data-testid={`inspector-watch-stop-${th.id}`}
                        >
                          <Trash2 size={12} />
                          {t("bots.inspector.stopWatch")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
                {externalWatches.map((w) => {
                  const fb = watchFeedbackById[w.id];
                  const busyThis = busyWatchId === w.id;
                  return (
                    <div
                      key={w.id}
                      className={
                        focusWatchId === w.id
                          ? "bot-inspector-card is-focused"
                          : "bot-inspector-card"
                      }
                      data-testid={`inspector-watch-${w.id}`}
                    >
                      <div className="bot-routine-head">
                        <strong>{w.targetSummary || w.externalRefId}</strong>
                        <div className="bot-routine-badges">
                          <Badge tone="neutral">{w.provider}</Badge>
                          <Badge tone="info">{t("bots.header.silentWatch")}</Badge>
                        </div>
                      </div>
                      {w.lastStatus && (
                        <p className="bot-row-sub">{botStatusText(t, w.lastStatus)}</p>
                      )}
                      {fb && (
                        <p
                          className={
                            fb.tone === "error"
                              ? "bot-watch-feedback is-error"
                              : "bot-watch-feedback"
                          }
                          role={fb.tone === "error" ? "alert" : "status"}
                        >
                          {fb.text}
                        </p>
                      )}
                      <div className="bot-routine-actions">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyThis}
                          onClick={async () => {
                            setBusyWatchId(w.id);
                            try {
                              const res = await model.checkWatchNow(bot.id, w.id);
                              setWatchFeedbackById((prev) => ({
                                ...prev,
                                [w.id]: {
                                  tone: res.ok ? "info" : "error",
                                  text:
                                    res.message ||
                                    (res.ok
                                      ? t("bots.inspectorExtra.watchChecked")
                                      : t("bots.inspectorExtra.watchCheckFailed")),
                                },
                              }));
                            } finally {
                              setBusyWatchId(null);
                            }
                          }}
                          data-testid={`inspector-watch-check-${w.id}`}
                        >
                          <RefreshCw size={12} />
                          {t("bots.inspector.checkNow")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busyThis}
                          onClick={async () => {
                            setBusyWatchId(w.id);
                            try {
                              const res = await model.stopWatch(bot.id, w.id);
                              if (!res.ok) {
                                setWatchFeedbackById((prev) => ({
                                  ...prev,
                                  [w.id]: {
                                    tone: "error",
                                    text: res.submissionUnknown
                                      ? t("bots.inspectorExtra.watchStopUnknown")
                                      : res.error || t("bots.inspectorExtra.watchStopFailed"),
                                  },
                                }));
                              }
                            } finally {
                              setBusyWatchId(null);
                            }
                          }}
                          data-testid={`inspector-watch-stop-${w.id}`}
                        >
                          <Trash2 size={12} />
                          {t("bots.inspector.stopWatch")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {routines.length === 0 && openThreads.length === 0 && externalWatches.length === 0 ? (
              <EmptyState
                size="compact"
                icon={<Clock size={22} />}
                title={t("bots.inspectorExtra.routinesEmptyTitle")}
                description={t("bots.inspectorExtra.routinesEmptyDesc")}
              />
            ) : (
              routines.map((rt) => {
                const st = routineStatusBadge(rt.status, t);
                const guardrails = guardrailSummary(rt, t);
                return (
                  <div
                    key={rt.id}
                    className="bot-inspector-card"
                    data-testid={`routine-card-${rt.id}`}
                  >
                    <div className="bot-routine-head">
                      <strong>{rt.title}</strong>
                      <div className="bot-routine-badges">
                        <Badge tone="neutral">{routineKindLabel(rt.kind, t)}</Badge>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </div>
                    </div>
                    {rt.goal && <p className="bot-row-sub">{rt.goal}</p>}
                    {rt.lastSummary && <p className="bot-routine-summary">{rt.lastSummary}</p>}
                    <div className="bot-routine-meta">
                      {rt.scheduleLabel && <span>{rt.scheduleLabel}</span>}
                      {rt.nextRunAt > 0 && rt.status === "active" && (
                        <span>
                          {t("bots.inspectorExtra.nextRun", {
                            time: formatNextRunTime(rt.nextRunAt, Date.now(), locale),
                          })}
                        </span>
                      )}
                      {guardrails && <span>{guardrails}</span>}
                    </div>
                    <div className="bot-routine-actions">
                      {rt.status !== "done" && rt.status !== "cancelled" && (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => void model.toggleRoutine(bot.id, rt)}
                          >
                            {rt.status === "paused" ? <Play size={12} /> : <Pause size={12} />}
                            {rt.status === "paused"
                              ? t("bots.inspectorExtra.resumeRoutine")
                              : t("bots.inspectorExtra.pauseRoutine")}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => void model.runRoutineNow(bot.id, rt.id)}
                          >
                            {t("bots.inspectorExtra.runRoutineNow")}
                          </Button>
                        </>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setPendingDeleteRoutine(rt)}
                      >
                        <Trash2 size={12} />
                        {t("bots.inspectorExtra.deleteRoutine")}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === "library" && (
          <div className="bot-inspector-section-stack" data-testid="inspector-library-panel">
            <div className="bot-inspector-section-group">
              <div className="bot-inspector-sec-label">
                <span>
                  {t("bots.inspector.memoriesCount", { count: library?.memories.length ?? 0 })}
                </span>
                <span>{t("bots.inspector.memoriesForgetHint")}</span>
              </div>
              {(library?.memories.length ?? 0) === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<BookOpen size={20} />}
                  title={t("bots.inspectorExtra.memoriesEmptyTitle")}
                  description={t("bots.inspector.memoriesEmptyDesc")}
                />
              ) : (
                <div className="bot-insp-flat-card">
                  {library!.memories.map((mem) => (
                    <div key={mem.id} className="bot-insp-mem-row">
                      <div className="bot-insp-mem-copy">
                        <strong>{mem.summary}</strong>
                        {mem.content && <p className="bot-row-sub">{mem.content}</p>}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("bots.inspectorExtra.forgetMemoryAria")}
                        onClick={() => setPendingDeleteMemory(mem)}
                      >
                        <X size={13} />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bot-inspector-section-group">
              <div className="bot-inspector-sec-label">
                <span>
                  {t("bots.inspector.artifactsCount", { count: library?.artifacts.length ?? 0 })}
                </span>
                <span>{t("bots.inspector.artifactsPreviewHint")}</span>
              </div>
              {(library?.artifacts.length ?? 0) === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<FileText size={20} />}
                  title={t("bots.inspectorExtra.artifactsEmptyTitle")}
                  description={t("bots.inspectorExtra.artifactsEmptyDesc")}
                />
              ) : (
                <div className="bot-insp-flat-card">
                  {library!.artifacts.map((art) => (
                    <div key={art.id} className="bot-insp-art-row">
                      <Button
                        type="button"
                        variant="ghost"
                        size="auto"
                        align="start"
                        className="w-full gap-2"
                        onClick={() => void handleOpenArtifact(art)}
                      >
                        <FileText size={14} />
                        <div className="bot-artifact-copy">
                          <strong>{art.title}</strong>
                          <span>{art.summary || formatRelativeTime(art.createdAt, locale)}</span>
                        </div>
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "computer" && (
          <div className="bot-inspector-section-stack" data-testid="inspector-computer-panel">
            <div className="bot-inspector-section-group">
              <div className="bot-inspector-sec-label">
                <span>{t("bots.inspectorExtra.cloudComputerTitle")}</span>
              </div>
              <SettingsGroupCard density="compact">
                <SettingsRow
                  label={t("bots.inspector.runState")}
                  description={
                    bot.computerDetail ||
                    (computer
                      ? t("bots.inspectorExtra.computerPolicy", {
                          mode: computer.keepAliveMode || "smart",
                          env: computer.arenaEnabled
                            ? t("bots.inspectorExtra.computerEnvCloud")
                            : t("bots.inspectorExtra.computerEnvLocal"),
                        })
                      : t("bots.inspector.autoSleepDesc"))
                  }
                  control={
                    <span className="bot-svc-state-inline">
                      <span
                        className={
                          bot.computerState === "ready" || bot.computerState === "working"
                            ? "bot-cap-dot is-ok"
                            : bot.computerState === "error"
                              ? "bot-cap-dot is-error"
                              : bot.computerState === "waking"
                                ? "bot-cap-dot is-warn"
                                : "bot-cap-dot"
                        }
                        aria-hidden="true"
                      />
                      <span>{t(`bots.state.${bot.computerState}`)}</span>
                    </span>
                  }
                />
                <SettingsRow
                  label={t("bots.inspector.keepAlive")}
                  description={t("bots.inspector.keepAliveDesc")}
                  control={
                    <Switch
                      checked={Boolean(bot.keepAlive)}
                      aria-label={t("bots.inspector.keepAlive")}
                      data-testid="bot-computer-keepalive-switch"
                      onCheckedChange={(checked) =>
                        void model.updateBot(bot.id, { keepAlive: checked })
                      }
                    />
                  }
                />
              </SettingsGroupCard>
              <div className="bot-routine-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  shape="pill"
                  onClick={() => void model.wakeComputer(bot.id)}
                  data-testid="bot-computer-wake-btn"
                >
                  <Power size={13} />
                  {t("bots.inspectorExtra.wakeComputer")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  onClick={() => void model.sleepComputer(bot.id)}
                  data-testid="bot-computer-sleep-btn"
                >
                  {t("bots.inspectorExtra.sleepComputer")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  onClick={() => void model.loadComputer(bot.id)}
                >
                  <RefreshCw size={13} />
                  {t("bots.inspectorExtra.refresh")}
                </Button>
              </div>
            </div>

            {deviceJobs.length > 0 && (
              <div className="bot-inspector-card">
                <div className="bot-inspector-card-head">
                  <Laptop size={15} />
                  <strong>{t("bots.inspectorExtra.recentDeviceJobs")}</strong>
                </div>
                <div className="bot-device-jobs">
                  {deviceJobs.slice(0, 5).map((job) => (
                    <div key={job.id} className="bot-device-job-row">
                      <div className="bot-device-job-copy">
                        <strong>{job.projectName}</strong>
                        <small>{job.lastStep || botStatusText(t, job.status)}</small>
                      </div>
                      {(job.status === "running" || job.status === "pending_approval") && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void model.stopBotDeviceJob(bot.id, job.id)}
                        >
                          <Square size={12} />
                          {t("bots.inspectorExtra.stopJob")}
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="bot-inspector-card">
              <strong>{t("bots.inspectorExtra.recentCloudRuns")}</strong>
              {!computer || computer.runs.length === 0 ? (
                <p className="bot-row-sub">{t("bots.inspectorExtra.noCloudRuns")}</p>
              ) : (
                <div className="bot-run-list">
                  {computer.runs.slice(0, 15).map((run) => (
                    <div key={run.id} className="bot-run-item">
                      <div className="bot-routine-head">
                        <span>{run.title || run.trigger}</span>
                        <Badge tone={run.outcome === "error" ? "danger" : "neutral"}>
                          {Math.max(1, Math.round(run.durationMs / 1000))}s
                        </Badge>
                      </div>
                      {run.summary && <p className="bot-row-sub">{run.summary}</p>}
                      {run.manifest?.model && (
                        <small className="bot-run-manifest">
                          {t("bots.inspectorExtra.runModel", { model: run.manifest.model })}
                          {run.manifest.reasoningEffort ? ` · ${run.manifest.reasoningEffort}` : ""}
                        </small>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={deleteBotOpen}
        onOpenChange={setDeleteBotOpen}
        tone="destructive"
        title={t("bots.delete.title", { name: bot.name })}
        description={t("bots.delete.desc")}
        confirmLabel={t("bots.delete.confirm")}
        cancelLabel={t("bots.delete.cancel")}
        pending={deletingBot}
        onConfirm={() => {
          setDeletingBot(true);
          void model.deleteBot(bot.id).finally(() => {
            setDeletingBot(false);
            setDeleteBotOpen(false);
          });
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDeleteRoutine)}
        onOpenChange={(open) => !open && setPendingDeleteRoutine(null)}
        tone="destructive"
        title={t("bots.inspectorExtra.deleteRoutineTitle", {
          title: pendingDeleteRoutine?.title ?? "",
        })}
        description={t("bots.inspectorExtra.deleteRoutineConfirmDesc")}
        confirmLabel={t("bots.inspectorExtra.deleteRoutineConfirm")}
        cancelLabel={t("bots.inspectorExtra.deleteRoutineCancel")}
        onConfirm={() => {
          if (pendingDeleteRoutine) {
            void model.deleteRoutine(bot.id, pendingDeleteRoutine.id);
          }
          setPendingDeleteRoutine(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDeleteMemory)}
        onOpenChange={(open) => !open && setPendingDeleteMemory(null)}
        tone="destructive"
        title={t("bots.inspectorExtra.forgetMemoryTitle")}
        description={t("bots.inspectorExtra.forgetMemoryConfirmDesc")}
        confirmLabel={t("bots.inspectorExtra.forgetMemoryConfirm")}
        cancelLabel={t("bots.inspectorExtra.forgetMemoryCancel")}
        onConfirm={() => {
          if (pendingDeleteMemory) {
            void model.forgetMemory(bot.id, pendingDeleteMemory.id);
          }
          setPendingDeleteMemory(null);
        }}
      />

      <Dialog
        open={Boolean(previewArtifact)}
        onOpenChange={(open) => !open && setPreviewArtifact(null)}
      >
        <DialogContent size="lg" data-testid="bot-artifact-dialog">
          <DialogHeader>
            <DialogTitle>{previewArtifact?.title}</DialogTitle>
          </DialogHeader>
          {previewArtifact && (
            <div className="bot-reader-body">
              <div className="bot-brain-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    copyContent(
                      previewArtifact.id,
                      previewArtifact.content ?? previewArtifact.summary,
                    )
                  }
                >
                  {copiedKey === previewArtifact.id ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === previewArtifact.id
                    ? t("bots.inspectorExtra.copied")
                    : t("bots.inspectorExtra.copyFullText")}
                </Button>
              </div>
              <MessageResponse>
                {previewArtifact.content ?? previewArtifact.summary}
              </MessageResponse>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </aside>
  );
}
