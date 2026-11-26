import React, { useEffect, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Laptop,
  MessageSquare,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { Badge, Callout, ConfirmDialog } from "@areal/ui";
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { resolveDingTalkAuthUrls, type DevicePairingPreview, type UserDevice } from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

function sandboxLabel(mode: string): string {
  switch (mode) {
    case "read-only":
      return "只读";
    case "danger-full-access":
      return "完全访问";
    default:
      return "工作区可写";
  }
}

export function BotServicesView({
  model,
  onSelectBot,
  onOpenExternal,
}: {
  model: BotsWorkspaceModel;
  onSelectBot: (botId: string) => void;
  onOpenExternal?: (url: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [category, setCategory] = useState<"apps" | "builtin">("apps");
  const [dtBusy, setDtBusy] = useState(false);
  const [dtDisconnectOpen, setDtDisconnectOpen] = useState(false);
  const [dtLinkError, setDtLinkError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [showAddDevice, setShowAddDevice] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairFeedback, setPairFeedback] = useState<string | null>(null);
  const [pairPreview, setPairPreview] = useState<DevicePairingPreview | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<UserDevice | null>(null);

  useEffect(() => {
    void model.loadDingTalkConnector(false);
    void model.loadUserDingTalkThreads();
    void model.loadUserDevices();
  }, [model.loadDingTalkConnector, model.loadUserDevices, model.loadUserDingTalkThreads]);

  const dt = model.dingTalkConnector;
  const hasScope = (scope: string) => (dt.scopes ?? []).includes(scope);
  const authUrls = resolveDingTalkAuthUrls(
    dt.pendingAuth?.verificationUrl,
    dt.pendingAuth?.userCode,
  );

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const openAuthLink = async (url: string) => {
    setDtLinkError(null);
    const trimmed = url.trim();
    const isHttp = trimmed.startsWith("https://") || trimmed.startsWith("http://");
    if (!isHttp) {
      setDtLinkError(
        "桌面端不直接拉起自定义协议链接，请复制下方网页授权链接在浏览器或钉钉中打开。",
      );
      return;
    }
    try {
      if (onOpenExternal) {
        await onOpenExternal(trimmed);
      } else {
        window.open(trimmed, "_blank", "noopener,noreferrer");
      }
    } catch (cause) {
      setDtLinkError(
        cause instanceof Error
          ? `无法自动打开外部链接（${cause.message}），请复制授权链接手动打开。`
          : "无法自动打开外部链接，请复制授权链接手动打开。",
      );
    }
  };

  const handleToggleScope = async (scope: string) => {
    if (dtBusy) return;
    setDtBusy(true);
    const cur = dt.scopes ?? [];
    const next = cur.includes(scope) ? cur.filter((x) => x !== scope) : [...cur, scope];
    await model.updateDingTalkScopes(next);
    setDtBusy(false);
  };

  const handleLookupPairCode = async () => {
    if (!pairCode.trim() || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    const res = await model.lookupDevicePairing(pairCode.trim());
    setPairBusy(false);
    if (res.ok && res.preview) {
      setPairPreview(res.preview);
    } else {
      setPairPreview(null);
      setPairFeedback(res.error || "配对码无效或已过期");
    }
  };

  const handleConfirmPair = async () => {
    if (!pairPreview || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    const res = await model.confirmDevicePairing(pairPreview.code);
    setPairBusy(false);
    if (res.ok) {
      setPairPreview(null);
      setPairCode("");
      setShowAddDevice(false);
      setPairFeedback(`已确认授权“${res.deviceName || pairPreview.deviceName}”，等待电脑自动上线`);
    } else {
      setPairFeedback(res.error || "配对确认失败");
    }
  };

  return (
    <div className="bot-subpage" data-testid="bot-services-view">
      <header className="bot-subpage-header">
        <div className="bot-subpage-header-copy">
          <h1>{t("bots.services.title")}</h1>
          <p>管理钉钉个人授权、本机电脑配对以及内置云端能力。</p>
        </div>
        <SettingsSegmentedTabs
          value={category}
          onValueChange={setCategory}
          ariaLabel={t("bots.services.title")}
          items={[
            { value: "apps", label: t("bots.services.apps") },
            { value: "builtin", label: t("bots.services.builtin") },
          ]}
        />
      </header>

      <div className="bot-subpage-body">
        {category === "apps" ? (
          <>
            {/* 钉钉个人连接器 */}
            <section className="bot-panel-card" data-testid="bot-dingtalk-connector-card">
              <div className="bot-service-head">
                <div className="bot-service-identity">
                  <span className="bot-service-icon is-info" aria-hidden="true">
                    <MessageSquare size={18} />
                  </span>
                  <div>
                    <div className="bot-service-title-row">
                      <h2>钉钉</h2>
                      <Badge
                        tone={
                          dt.status === "connected"
                            ? "success"
                            : dt.status === "pending_auth" || dt.status === "expired"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {dt.status === "connected"
                          ? "已连接"
                          : dt.status === "pending_auth"
                            ? "等待确认"
                            : dt.status === "expired"
                              ? "已过期"
                              : "未连接"}
                      </Badge>
                    </div>
                    <p className="bot-row-sub">
                      {dt.status === "connected"
                        ? `${dt.orgName ? `${dt.orgName} · ` : ""}${dt.accountName || "已绑定本人账号"}`
                        : "关联个人钉钉账号，支持单聊代发消息与自动感知同事回复"}
                    </p>
                  </div>
                </div>

                {dt.status === "connected" ? (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={dtBusy}
                    onClick={() => setDtDisconnectOpen(true)}
                    data-testid="bot-dingtalk-disconnect-btn"
                  >
                    断开
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={dtBusy}
                    onClick={() => {
                      setDtBusy(true);
                      void model.startDingTalkConnect().finally(() => setDtBusy(false));
                    }}
                    data-testid="bot-dingtalk-connect-btn"
                  >
                    {dtBusy ? "处理中…" : dt.status === "pending_auth" ? "重新获取" : "连接"}
                  </Button>
                )}
              </div>

              {dt.lastError && <Callout tone="danger">{dt.lastError}</Callout>}

              {dt.status === "pending_auth" && dt.pendingAuth && (
                <div className="bot-device-flow-box">
                  <p className="bot-row-sub">请打开授权页并选择对应组织完成确认登录：</p>
                  {dt.pendingAuth.userCode && (
                    <div className="bot-code-row">
                      <code className="bot-device-code">{dt.pendingAuth.userCode}</code>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => copyText("dt-code", dt.pendingAuth!.userCode!)}
                      >
                        {copiedId === "dt-code" ? <Check size={13} /> : <Copy size={13} />}
                        {copiedId === "dt-code" ? "已复制" : "复制授权码"}
                      </Button>
                    </div>
                  )}
                  {dtLinkError && <Callout tone="warning">{dtLinkError}</Callout>}
                  <div className="bot-form-row-actions">
                    {authUrls.webUrl && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void openAuthLink(authUrls.webUrl)}
                      >
                        <ExternalLink size={13} />
                        打开钉钉授权页
                      </Button>
                    )}
                    {authUrls.webUrl && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => copyText("dt-url", authUrls.webUrl)}
                      >
                        {copiedId === "dt-url" ? <Check size={13} /> : <Copy size={13} />}
                        {copiedId === "dt-url" ? "已复制链接" : "复制授权链接"}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={dtBusy}
                      onClick={() => {
                        setDtBusy(true);
                        void model.loadDingTalkConnector(true).finally(() => setDtBusy(false));
                      }}
                    >
                      <RefreshCw size={13} />
                      刷新状态
                    </Button>
                  </div>
                </div>
              )}

              {dt.status === "connected" && (
                <div className="bot-connected-scopes">
                  <div className="bot-routine-head">
                    <span className="bot-field-label">已授权能力（对外发送前均需审批确认）</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={dtBusy}
                      onClick={() => {
                        setDtBusy(true);
                        void model.loadDingTalkConnector(true).finally(() => setDtBusy(false));
                      }}
                    >
                      <RefreshCw size={12} />
                      刷新
                    </Button>
                  </div>
                  <div className="bot-scope-chips">
                    <Button
                      type="button"
                      size="chip"
                      variant={hasScope("dm_send") ? "secondary" : "outline"}
                      disabled={dtBusy}
                      onClick={() => void handleToggleScope("dm_send")}
                    >
                      {hasScope("dm_send") ? "✓ 单聊代发消息" : "单聊代发消息"}
                    </Button>
                    <Button
                      type="button"
                      size="chip"
                      variant={hasScope("dm_read") ? "secondary" : "outline"}
                      disabled={dtBusy}
                      onClick={() => void handleToggleScope("dm_read")}
                    >
                      {hasScope("dm_read") ? "✓ 自动读取单聊回复" : "自动读取单聊回复"}
                    </Button>
                  </div>

                  {model.userDingTalkThreads.length > 0 && (
                    <div className="bot-global-threads">
                      <span className="bot-field-label">
                        活跃单聊跟进（{model.userDingTalkThreads.length}）
                      </span>
                      {model.userDingTalkThreads.map((th) => (
                        <div key={th.id} className="bot-global-thread-row">
                          <div className="bot-global-thread-copy">
                            <strong>
                              {th.peerName} · {th.botName}
                            </strong>
                            <small>{th.replySummary || th.purpose}</small>
                          </div>
                          <div className="bot-routine-actions">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => onSelectBot(th.botId)}
                            >
                              进入对话
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label="停止跟进"
                              onClick={() => void model.closeExternalThread(th.botId, th.id)}
                            >
                              <X size={13} />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* 个人电脑（Devices） */}
            <section className="bot-panel-card" data-testid="bot-devices-card">
              <div className="bot-service-head">
                <div className="bot-service-identity">
                  <span className="bot-service-icon" aria-hidden="true">
                    <Terminal size={18} />
                  </span>
                  <div>
                    <div className="bot-service-title-row">
                      <h2>个人电脑</h2>
                      <Badge tone="neutral">{model.userDevices.length} 台已配对</Badge>
                    </div>
                    <p className="bot-row-sub">
                      通过 areal-bot CLI 配对你的工作电脑，授权指定 Bot
                      安全访问允许的目录与代码项目。
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowAddDevice((open) => !open)}
                  data-testid="bot-devices-add-btn"
                >
                  <Plus size={14} />
                  {showAddDevice ? "收起配对" : "配对新电脑"}
                </Button>
              </div>

              {pairFeedback && <Callout tone="info">{pairFeedback}</Callout>}

              {showAddDevice && (
                <div className="bot-device-flow-box">
                  <div className="bot-field">
                    <span className="bot-field-label">方式一：输入电脑终端显示的 6 位配对码</span>
                    <div className="bot-code-input-row">
                      <Input
                        value={pairCode}
                        onChange={(e) => setPairCode(e.target.value)}
                        placeholder="输入 6 位配对码"
                        data-testid="bot-device-pair-code-input"
                      />
                      <Button
                        type="button"
                        size="sm"
                        disabled={pairBusy || !pairCode.trim()}
                        onClick={() => void handleLookupPairCode()}
                        data-testid="bot-device-pair-lookup-btn"
                      >
                        查看设备信息
                      </Button>
                    </div>
                  </div>

                  {pairPreview && (
                    <div className="bot-pair-preview">
                      <strong>
                        {pairPreview.deviceName}（{pairPreview.hostname}）
                      </strong>
                      <p className="bot-row-sub">
                        系统：{pairPreview.os}/{pairPreview.arch} · 权限上限：
                        {sandboxLabel(pairPreview.maxSandboxMode)}
                      </p>
                      <p className="bot-row-sub">
                        允许目录：{pairPreview.allowedDirs.join("、") || "无"}
                      </p>
                      <div className="bot-form-row-actions">
                        <Button
                          type="button"
                          size="sm"
                          disabled={pairBusy}
                          onClick={() => void handleConfirmPair()}
                          data-testid="bot-device-pair-confirm-btn"
                        >
                          确认授权此电脑
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setPairPreview(null)}
                        >
                          放弃配对
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="bot-field">
                    <span className="bot-field-label">方式二：生成终端一键安装与配对命令</span>
                    <div className="bot-form-row-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={pairBusy}
                        onClick={() => {
                          setPairBusy(true);
                          void model.startAppPairing().finally(() => setPairBusy(false));
                        }}
                        data-testid="bot-device-gen-cli-btn"
                      >
                        生成配对命令
                      </Button>
                    </div>
                    {model.appPairing && (
                      <div className="bot-cli-cmd-box">
                        <pre className="bot-card-pre">
                          {model.appPairing.oneLineCommand || model.appPairing.command}
                        </pre>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            copyText(
                              "cli-cmd",
                              model.appPairing!.oneLineCommand || model.appPairing!.command,
                            )
                          }
                        >
                          {copiedId === "cli-cmd" ? <Check size={13} /> : <Copy size={13} />}
                          {copiedId === "cli-cmd" ? "已复制命令" : "复制命令"}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {model.userDevices.length > 0 && (
                <div className="bot-device-list">
                  {model.userDevices.map((dev) => (
                    <div key={dev.id} className="bot-device-row">
                      <div className="bot-device-row-copy">
                        <div className="bot-service-title-row">
                          <Laptop size={15} />
                          <strong>{dev.name}</strong>
                          <Badge tone={dev.online ? "success" : "neutral"}>
                            {dev.online ? "在线" : "离线"}
                          </Badge>
                          <Badge tone="neutral">{sandboxLabel(dev.maxSandboxMode)}</Badge>
                        </div>
                        <p className="bot-row-sub">
                          {dev.hostname} · {dev.os}/{dev.arch} · {dev.projects.length} 个项目
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setRevokeTarget(dev)}
                      >
                        <Trash2 size={13} />
                        解绑
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        ) : (
          <section className="bot-panel-card">
            <h2>内置云端能力</h2>
            <p className="bot-row-sub">
              每个专属 Bot 由 Bot Gateway 统一调度，默认具备以下内置能力：
            </p>
            <ul className="bot-builtin-list">
              <li>
                <strong>持久化大脑与记忆</strong>
                <span>自动维护 SOUL.md、AGENTS.md、MEMORY.md 与任务断点交接文件。</span>
              </li>
              <li>
                <strong>异步委托与周期巡检</strong>
                <span>
                  支持一次性深度调研、定时跟进闹钟与零干扰巡检，仅在有进展或需审批时触达。
                </span>
              </li>
              <li>
                <strong>审批护栏与结构化卡片</strong>
                <span>高风险对外操作与本机执行强制进入审批卡片，支持草稿修改与任务级免再问。</span>
              </li>
              <li>
                <strong>通用 Artifact 资料托管</strong>
                <span>所有研究报告与交付物沉淀在资料库，支持按需托管外链分享。</span>
              </li>
            </ul>
          </section>
        )}
      </div>

      <ConfirmDialog
        open={dtDisconnectOpen}
        onOpenChange={setDtDisconnectOpen}
        tone="destructive"
        title="断开钉钉连接？"
        description="断开后所有 Bot 将停止代发钉钉消息与感知同事回复，历史记录不受影响，随时可重新授权。"
        confirmLabel="断开钉钉"
        cancelLabel="保持连接"
        onConfirm={() => {
          setDtDisconnectOpen(false);
          setDtBusy(true);
          void model.disconnectDingTalk().finally(() => setDtBusy(false));
        }}
      />

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        tone="destructive"
        title={`解绑电脑“${revokeTarget?.name ?? ""}”？`}
        description="解绑后所有 Bot 将无法再访问这台电脑上的项目，电脑本地文件不受影响。"
        confirmLabel="解绑电脑"
        cancelLabel="保留绑定"
        onConfirm={() => {
          if (revokeTarget) void model.revokeDevice(revokeTarget.id);
          setRevokeTarget(null);
        }}
      />
    </div>
  );
}
