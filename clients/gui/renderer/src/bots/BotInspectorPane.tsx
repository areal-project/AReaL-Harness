import React, { useEffect, useState } from "react";
import {
  BookOpen,
  Check,
  Clock,
  Copy,
  FileText,
  Laptop,
  Monitor,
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
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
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
import { BotMascot } from "./BotMascot.js";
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
  onTabChange,
  onClose,
}: {
  bot: BotItem;
  model: BotsWorkspaceModel;
  tab: BotInspectorTab;
  onTabChange: (tab: BotInspectorTab) => void;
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

  const [librarySection, setLibrarySection] = useState<"memories" | "artifacts" | "brain">(
    "memories",
  );
  const [brainFile, setBrainFile] = useState<
    "soul" | "agents" | "stakeholders" | "memory" | "skills"
  >("agents");
  const [previewArtifact, setPreviewArtifact] = useState<BotArtifact | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setEditing(false);
    setEditName(bot.name);
    setEditShape(bot.avatarShape);
    setEditColor(bot.avatarColor);
  }, [bot.id, bot.name, bot.avatarShape, bot.avatarColor]);

  const routines = model.routinesByBot[bot.id] ?? [];
  const library = model.libraryByBot[bot.id];
  const computer = model.computerByBot[bot.id];
  const deviceGrants = model.botDevicesByBot[bot.id] ?? [];
  const deviceJobs = model.deviceJobsByBot[bot.id] ?? [];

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

  const brainContent = (() => {
    if (!library) return "";
    switch (brainFile) {
      case "soul":
        return library.soulMd || "";
      case "agents":
        return library.agentsMd || "";
      case "stakeholders":
        return library.stakeholdersMd || "";
      case "memory":
        return library.memoryMd || "";
      case "skills":
        return library.skillsIndex || "";
    }
  })();

  return (
    <aside className="bot-inspector-pane" data-testid="bot-inspector-pane">
      <header className="bot-inspector-header">
        <Tabs value={tab} onValueChange={(v) => onTabChange(v as BotInspectorTab)}>
          <TabsList aria-label={t("bots.inspector.toggle")}>
            <TabsTrigger value="overview" data-testid="inspector-tab-overview">
              {t("bots.inspector.overview")}
            </TabsTrigger>
            <TabsTrigger value="routines" data-testid="inspector-tab-routines">
              {t("bots.inspector.routines")}
            </TabsTrigger>
            <TabsTrigger value="library" data-testid="inspector-tab-library">
              {t("bots.inspector.library")}
            </TabsTrigger>
            <TabsTrigger value="computer" data-testid="inspector-tab-computer">
              {t("bots.inspector.computer")}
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

      <div className="bot-inspector-body">
        {tab === "overview" && (
          <div className="bot-inspector-section-stack">
            <div className="bot-overview-hero">
              <BotMascot
                shape={editing ? editShape : bot.avatarShape}
                color={editing ? editColor : bot.avatarColor}
                size={64}
              />
              {!editing ? (
                <>
                  <h3>{bot.name}</h3>
                  {bot.tagline && <p className="bot-overview-tagline">{bot.tagline}</p>}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setEditing(true)}
                    data-testid="bot-overview-edit-btn"
                  >
                    <Pencil size={13} />
                    编辑资料
                  </Button>
                </>
              ) : (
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
                          variant={editShape === sh ? "outline" : "ghost"}
                          size="icon"
                          aria-label={sh}
                          onClick={() => setEditShape(sh)}
                        >
                          <BotMascot shape={sh} color={editColor} size={24} />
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
                          variant={editColor === col ? "outline" : "ghost"}
                          size="icon"
                          aria-label={col}
                          onClick={() => setEditColor(col)}
                        >
                          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                            <circle cx="9" cy="9" r="7" fill={col} />
                          </svg>
                          {editColor === col && <Check size={11} />}
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div className="bot-form-row-actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setEditing(false)}
                    >
                      放弃修改
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={savingEdit || !editName.trim()}
                      data-testid="bot-edit-save-btn"
                    >
                      {savingEdit ? "保存中…" : "保存资料"}
                    </Button>
                  </div>
                </form>
              )}
            </div>

            <div className="bot-inspector-card">
              <div className="bot-toggle-row">
                <div>
                  <strong>消息提醒</strong>
                  <p className="bot-row-sub">任务完成或需要你确认时发送提醒。</p>
                </div>
                <Switch
                  checked={bot.notificationsEnabled}
                  aria-label="消息提醒"
                  onCheckedChange={(checked) =>
                    void model.updateBot(bot.id, { notificationsEnabled: checked })
                  }
                />
              </div>
            </div>

            <div className="bot-inspector-card">
              <div className="bot-inspector-card-head">
                <Laptop size={15} />
                <strong>已授权个人电脑</strong>
              </div>
              {deviceGrants.length === 0 ? (
                <p className="bot-row-sub">
                  尚未绑定个人电脑。前往左侧底部「连接服务」完成配对后可在此按 Bot 授权。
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

              {deviceJobs.length > 0 && (
                <div className="bot-device-jobs">
                  <span className="bot-field-label">近期本机执行记录</span>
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
              )}
            </div>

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
              <span>共 {routines.length} 项任务</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void model.loadRoutines(bot.id)}
              >
                <RefreshCw size={13} />
                刷新
              </Button>
            </div>
            {routines.length === 0 ? (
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
            <SettingsSegmentedTabs
              value={librarySection}
              onValueChange={setLibrarySection}
              ariaLabel="资料与记忆分区"
              items={[
                { value: "memories", label: `记忆 (${library?.memories.length ?? 0})` },
                { value: "artifacts", label: `产物 (${library?.artifacts.length ?? 0})` },
                { value: "brain", label: "大脑文件" },
              ]}
            />

            {librarySection === "memories" &&
              ((library?.memories.length ?? 0) === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<BookOpen size={22} />}
                  title="还没有沉淀记忆"
                  description="在对话中分享你的偏好、目标或明确说“记住这件事”，Bot 会自动整理到这里。"
                />
              ) : (
                library!.memories.map((mem) => (
                  <div key={mem.id} className="bot-inspector-card">
                    <div className="bot-routine-head">
                      <Badge tone="neutral">{mem.scope}</Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="遗忘这条记忆"
                        onClick={() => setPendingDeleteMemory(mem)}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                    <strong>{mem.summary}</strong>
                    {mem.content && <p className="bot-row-sub">{mem.content}</p>}
                  </div>
                ))
              ))}

            {librarySection === "artifacts" &&
              ((library?.artifacts.length ?? 0) === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<FileText size={22} />}
                  title="还没有产出文档"
                  description="后台调研简报、分析报告和归档交付物会保存在这里，随时预览或复制。"
                />
              ) : (
                library!.artifacts.map((art) => (
                  <Button
                    key={art.id}
                    type="button"
                    variant="surface"
                    size="auto"
                    align="start"
                    className="w-full gap-2"
                    onClick={() => void handleOpenArtifact(art)}
                  >
                    <FileText size={15} />
                    <div className="bot-artifact-copy">
                      <strong>{art.title}</strong>
                      <span>{art.summary || formatRelativeTime(art.createdAt, locale)}</span>
                    </div>
                  </Button>
                ))
              ))}

            {librarySection === "brain" && (
              <div className="bot-inspector-card">
                <div className="bot-brain-tabs">
                  {(
                    [
                      ["agents", "AGENTS.md"],
                      ["soul", "SOUL.md"],
                      ["memory", "MEMORY.md"],
                      ["stakeholders", "STAKEHOLDERS.md"],
                      ["skills", "Skills"],
                    ] as const
                  ).map(([key, label]) => (
                    <Button
                      key={key}
                      type="button"
                      size="chip"
                      variant={brainFile === key ? "secondary" : "ghost"}
                      onClick={() => setBrainFile(key)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
                {brainContent ? (
                  <>
                    <div className="bot-brain-actions">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => copyContent(brainFile, brainContent)}
                      >
                        {copiedKey === brainFile ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === brainFile ? "已复制" : "复制原文"}
                      </Button>
                    </div>
                    <pre className="bot-brain-pre">{brainContent}</pre>
                  </>
                ) : (
                  <p className="bot-row-sub">该文件当前为空，Bot 会在工作过程中按需维护。</p>
                )}
              </div>
            )}
          </div>
        )}

        {tab === "computer" && (
          <div className="bot-inspector-section-stack" data-testid="inspector-computer-panel">
            <div className="bot-inspector-card">
              <div className="bot-routine-head">
                <div className="bot-inspector-card-head">
                  <Monitor size={15} />
                  <strong>专属云端电脑</strong>
                </div>
                <Badge
                  tone={
                    bot.computerState === "ready"
                      ? "success"
                      : bot.computerState === "error"
                        ? "danger"
                        : bot.computerState === "waking" || bot.computerState === "working"
                          ? "warning"
                          : "neutral"
                  }
                >
                  {t(`bots.state.${bot.computerState}`)}
                </Badge>
              </div>
              {bot.computerDetail && <p className="bot-row-sub">{bot.computerDetail}</p>}
              {computer && (
                <p className="bot-row-sub">
                  保活策略：{computer.keepAliveMode || "smart"} · 云端环境：
                  {computer.arenaEnabled ? "已启用" : "本地模式"}
                </p>
              )}
              <div className="bot-routine-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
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
                  onClick={() => void model.sleepComputer(bot.id)}
                  data-testid="bot-computer-sleep-btn"
                >
                  休眠省电
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void model.loadComputer(bot.id)}
                >
                  <RefreshCw size={13} />
                  刷新
                </Button>
              </div>
            </div>

            <div className="bot-inspector-card">
              <strong>近期执行记录</strong>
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
        <DialogContent data-testid="bot-artifact-dialog">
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
