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
import { Badge, ConfirmDialog, EmptyState } from "@areal/ui";
import { SettingsGroupCard, SettingsRow } from "@areal/ui/compositions";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { Input } from "../components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { Switch } from "../components/ui/switch.js";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs.js";
import { MessageResponse } from "../components/ai-elements/message.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotColorSwatch, BotMascot } from "./BotMascot.js";
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  formatNextRunTime,
  formatRelativeTime,
  type AvatarShape,
  type BotArtifact,
  type BotInspectorTab,
  type BotItem,
  type BotMemoryItem,
  type BotRoutine,
  type DeviceSandboxMode,
} from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

function routineKindLabel(kind: BotRoutine["kind"]): string {
  switch (kind) {
    case "async_once":
      return "异步委托";
    case "followup_at":
      return "稍后跟进";
    case "recurring":
      return "周期巡检";
    default:
      return "后台任务";
  }
}

function routineStatusBadge(status: BotRoutine["status"]) {
  switch (status) {
    case "running":
      return { tone: "info" as const, label: "执行中" };
    case "waiting_external":
      return { tone: "warning" as const, label: "等待外部" };
    case "active":
      return { tone: "success" as const, label: "已开启" };
    case "paused":
      return { tone: "neutral" as const, label: "已暂停" };
    case "done":
      return { tone: "success" as const, label: "已完成" };
    default:
      return { tone: "neutral" as const, label: status };
  }
}

function guardrailSummary(rt: BotRoutine): string {
  const parts: string[] = [];
  if (rt.maxRunsPerDay && rt.maxRunsPerDay > 0) {
    parts.push(`今日 ${rt.runsToday ?? 0}/${rt.maxRunsPerDay}`);
  }
  if (rt.cooldownSec && rt.cooldownSec > 0) {
    const mins = Math.round(rt.cooldownSec / 60);
    parts.push(mins >= 60 ? `冷却 ${Math.round(mins / 60)}h` : `冷却 ${mins}m`);
  }
  if (rt.trustScope) parts.push("已授权免问");
  return parts.join(" · ");
}

export function BotInspectorPane({
  bot,
  model,
  tab,
  focusWatchId,
  onTabChange,
  onDraftFollowUp,
  onOpenServices,
  onClose,
}: {
  bot: BotItem;
  model: BotsWorkspaceModel;
  tab: BotInspectorTab;
  focusWatchId?: string | null;
  onTabChange: (tab: BotInspectorTab) => void;
  onDraftFollowUp?: (peerName: string, replied: boolean) => void;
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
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
    (w) => w.active && w.provider !== "dingtalk",
  );
  const trustedRoutines = routines.filter((r) => Boolean(r.trustScope));
  const library = model.libraryByBot[bot.id];
  const computer = model.computerByBot[bot.id];
  const deviceGrants = model.botDevicesByBot[bot.id] ?? [];
  const deviceJobs = model.deviceJobsByBot[bot.id] ?? [];
  const dt = model.dingTalkConnector;
  const hasDtScope = (scope: string) => (dt.scopes ?? []).includes(scope);

  const handleToggleDingTalkScope = async (scope: string) => {
    if (dtBusy || dt.status !== "connected") return;
    setDtBusy(true);
    const cur = dt.scopes ?? [];
    const next = cur.includes(scope) ? cur.filter((x) => x !== scope) : [...cur, scope];
    await model.updateConnectorScopes("dingtalk", next);
    setDtBusy(false);
  };

  const accountConnectors = [
    {
      key: "antcode" as const,
      label: "AntCode 蚂蚁代码",
      connectedDesc: "支持拉取/推送分支，提 PR 前强制审批确认。",
      disconnectedDesc: "未绑定 PAT，前往“连接服务”绑定后对全部 Bot 生效。",
    },
    {
      key: "arena" as const,
      label: "Arena 评测平台",
      connectedDesc: "支持运行评测与数据流水线查询。",
      disconnectedDesc: "未绑定令牌，前往“连接服务”绑定后对全部 Bot 生效。",
    },
    {
      key: "jiuzhou" as const,
      label: "九州发布",
      connectedDesc: "可查询发布单，触发发布与灰度操作强制审批确认。",
      disconnectedDesc: "未完成内网 BUC 授权，前往“连接服务”授权后生效。",
    },
  ];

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
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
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
                      <span className="bot-field-label">名称</span>
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        data-testid="bot-edit-name-input"
                      />
                    </label>
                    <div className="bot-field">
                      <span className="bot-field-label">外观形状</span>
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
                      <span className="bot-field-label">主题色</span>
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
                        放弃修改
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        shape="pill"
                        disabled={savingEdit || !editName.trim()}
                        data-testid="bot-edit-save-btn"
                      >
                        {savingEdit ? "保存中…" : "保存资料"}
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
                    管理连接服务
                  </Button>
                )}
              </div>
              <SettingsGroupCard density="compact">
                <SettingsRow
                  label={
                    <span className="bot-grant-title">
                      <span>钉钉单聊代发</span>
                      <Badge tone="neutral" size="sm">
                        账号级
                      </Badge>
                    </span>
                  }
                  description={
                    dt.status === "connected"
                      ? "对外发送前强制停下请你拍板，可内联修改草稿。"
                      : "未连接钉钉，前往左侧底部“连接服务”完成授权后生效。"
                  }
                  control={
                    dt.status === "connected" ? (
                      <Switch
                        checked={hasDtScope("dm_send")}
                        disabled={dtBusy}
                        aria-label="允许钉钉单聊代发"
                        onCheckedChange={() => void handleToggleDingTalkScope("dm_send")}
                      />
                    ) : (
                      <Badge tone="neutral">未连接</Badge>
                    )
                  }
                />
                <SettingsRow
                  label={
                    <span className="bot-grant-title">
                      <span>自动读取同事单聊回复</span>
                      <Badge tone="neutral" size="sm">
                        账号级
                      </Badge>
                    </span>
                  }
                  description="静默感知同事回复并汇报进展，无新消息不打扰。"
                  control={
                    dt.status === "connected" ? (
                      <Switch
                        checked={hasDtScope("dm_read")}
                        disabled={dtBusy}
                        aria-label="允许自动读取同事单聊回复"
                        onCheckedChange={() => void handleToggleDingTalkScope("dm_read")}
                      />
                    ) : (
                      <Badge tone="neutral">未连接</Badge>
                    )
                  }
                />
                {accountConnectors.map((item) => {
                  const st = model.connectors?.[item.key];
                  const status = st?.status ?? "disconnected";
                  const badgeTone =
                    status === "connected"
                      ? "success"
                      : status === "pending_auth" || status === "expired"
                        ? "warning"
                        : "neutral";
                  const badgeLabel =
                    status === "connected"
                      ? "已连接"
                      : status === "pending_auth"
                        ? "待确认"
                        : status === "expired"
                          ? "已过期"
                          : "未连接";
                  return (
                    <SettingsRow
                      key={item.key}
                      label={
                        <span className="bot-grant-title">
                          <span>{item.label}</span>
                          <Badge tone="neutral" size="sm">
                            账号级
                          </Badge>
                        </span>
                      }
                      description={
                        status === "connected"
                          ? st?.accountName || st?.tokenHint || item.connectedDesc
                          : item.disconnectedDesc
                      }
                      control={<Badge tone={badgeTone}>{badgeLabel}</Badge>}
                    />
                  );
                })}
                <SettingsRow
                  label={
                    <span className="bot-grant-title">
                      <span>已放行免再问专项</span>
                      <Badge tone="neutral" size="sm">
                        专项级
                      </Badge>
                    </span>
                  }
                  description={
                    trustedRoutines.length > 0
                      ? trustedRoutines.map((r) => r.title).join("、")
                      : "当前无免问放行专项，所有高风险操作均会停下请你拍板。"
                  }
                  control={
                    <Badge tone={trustedRoutines.length > 0 ? "info" : "neutral"}>
                      {trustedRoutines.length} 项
                    </Badge>
                  }
                />
              </SettingsGroupCard>
            </div>

            <div className="bot-inspector-card">
              <div className="bot-inspector-card-head">
                <Laptop size={15} />
                <strong>已授权个人电脑</strong>
                <Badge tone="neutral" size="sm">
                  本 Bot 级
                </Badge>
              </div>
              {deviceGrants.length === 0 ? (
                <p className="bot-row-sub">
                  尚未绑定个人电脑。前往左侧底部“连接服务”完成配对后可在此按 Bot 授权。
                </p>
              ) : (
                <div className="bot-grant-list">
                  {deviceGrants.map((grant) => (
                    <div key={grant.device.id} className="bot-grant-item">
                      <div className="bot-toggle-row">
                        <div className="bot-grant-title">
                          <strong>{grant.device.name}</strong>
                          <Badge tone={grant.device.online ? "success" : "neutral"}>
                            {grant.device.online ? "在线" : "离线"}
                          </Badge>
                        </div>
                        <Switch
                          checked={grant.granted}
                          aria-label={`授权 ${grant.device.name}`}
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
                            <SelectTrigger aria-label="权限级别">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="read-only">只读</SelectItem>
                              <SelectItem value="workspace-write">工作区可写</SelectItem>
                              <SelectItem value="danger-full-access">完全访问</SelectItem>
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
                              <SelectTrigger aria-label="默认项目">
                                <SelectValue placeholder="默认项目（可选）" />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__none__">不指定默认项目</SelectItem>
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
                label="消息提醒"
                description="任务完成或需要你拍板时发送提醒。"
                control={
                  <Switch
                    checked={bot.notificationsEnabled}
                    aria-label="消息提醒"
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
              <span>共 {routines.length + openThreads.length + externalWatches.length} 项任务</span>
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
                刷新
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
                            ? `${th.peerName} 已回复`
                            : `等待 ${th.peerName} 回复`}
                        </strong>
                        <div className="bot-routine-badges">
                          <Badge tone="neutral">{t("bots.header.dingtalkDm")}</Badge>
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
                                    res.message || (res.ok ? "已完成检查" : "检查失败，请稍后重试"),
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
                                      ? "网络中断，尚不确定是否已停止监听，请刷新确认。"
                                      : res.error || "停止监听失败，请稍后重试",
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
                      {w.lastStatus && <p className="bot-row-sub">{w.lastStatus}</p>}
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
                                    res.message || (res.ok ? "已完成检查" : "检查失败，请稍后重试"),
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
                                      ? "网络中断，尚不确定是否已停止监听，请刷新确认。"
                                      : res.error || "停止监听失败，请稍后重试",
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
                title="暂无后台任务"
                description="在对话里直接让 Bot 帮你异步调研、定时巡检或持续跟进某件事，它会自动在这里建立任务卡片。"
              />
            ) : (
              routines.map((rt) => {
                const st = routineStatusBadge(rt.status);
                const guardrails = guardrailSummary(rt);
                return (
                  <div
                    key={rt.id}
                    className="bot-inspector-card"
                    data-testid={`routine-card-${rt.id}`}
                  >
                    <div className="bot-routine-head">
                      <strong>{rt.title}</strong>
                      <div className="bot-routine-badges">
                        <Badge tone="neutral">{routineKindLabel(rt.kind)}</Badge>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </div>
                    </div>
                    {rt.goal && <p className="bot-row-sub">{rt.goal}</p>}
                    {rt.lastSummary && <p className="bot-routine-summary">{rt.lastSummary}</p>}
                    <div className="bot-routine-meta">
                      {rt.scheduleLabel && <span>{rt.scheduleLabel}</span>}
                      {rt.nextRunAt > 0 && rt.status === "active" && (
                        <span>下次：{formatNextRunTime(rt.nextRunAt, Date.now(), locale)}</span>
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
                            {rt.status === "paused" ? "恢复" : "暂停"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => void model.runRoutineNow(bot.id, rt.id)}
                          >
                            立即运行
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
                        删除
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
                  title="还没有沉淀记忆"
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
                        aria-label="遗忘这条记忆"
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
                  title="还没有产出文档"
                  description="后台调研简报、分析报告和归档交付物会保存在这里，随时预览或复制。"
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
                <span>专属云端电脑</span>
              </div>
              <SettingsGroupCard density="compact">
                <SettingsRow
                  label={t("bots.inspector.runState")}
                  description={
                    bot.computerDetail ||
                    (computer
                      ? `保活策略：${computer.keepAliveMode || "smart"} · ${computer.arenaEnabled ? "云端环境已启用" : "本地模式"}`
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
                  唤醒电脑
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  onClick={() => void model.sleepComputer(bot.id)}
                  data-testid="bot-computer-sleep-btn"
                >
                  休眠省电
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  onClick={() => void model.loadComputer(bot.id)}
                >
                  <RefreshCw size={13} />
                  刷新
                </Button>
              </div>
            </div>

            {deviceJobs.length > 0 && (
              <div className="bot-inspector-card">
                <div className="bot-inspector-card-head">
                  <Laptop size={15} />
                  <strong>近期本机执行记录</strong>
                </div>
                <div className="bot-device-jobs">
                  {deviceJobs.slice(0, 5).map((job) => (
                    <div key={job.id} className="bot-device-job-row">
                      <div className="bot-device-job-copy">
                        <strong>{job.projectName}</strong>
                        <small>{job.lastStep || job.status}</small>
                      </div>
                      {(job.status === "running" || job.status === "pending_approval") && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void model.stopBotDeviceJob(bot.id, job.id)}
                        >
                          <Square size={12} />
                          停止
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="bot-inspector-card">
              <strong>近期云端执行记录</strong>
              {!computer || computer.runs.length === 0 ? (
                <p className="bot-row-sub">暂无执行记录。</p>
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
                          模型：{run.manifest.model}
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
        title={`删除任务“${pendingDeleteRoutine?.title ?? ""}”？`}
        description="删除后将停止后续自动执行与提醒，已产出的文档仍保留在资料与记忆中。"
        confirmLabel="删除任务"
        cancelLabel="保留任务"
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
        title="遗忘这条记忆？"
        description="删除后该 Bot 后续对话将不再引用这条记录。"
        confirmLabel="删除记忆"
        cancelLabel="保留记忆"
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
                  {copiedKey === previewArtifact.id ? "已复制" : "复制全文"}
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
