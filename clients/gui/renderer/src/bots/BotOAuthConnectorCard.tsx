import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  MoreHorizontal,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import { Badge, Callout, ConfirmDialog } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Input } from "../components/ui/input.js";
import { BotErrorCallout } from "./BotErrorCallout.js";
import { BotServiceIcon, type BotServiceIconKind } from "./BotServiceIcon.js";
import {
  resolveDingTalkAuthUrls,
  validateSafeExternalAuthUrl,
  type ConnectorAuthMode,
  type PlatformConnectorProvider,
} from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

export interface ConnectorScopeOption {
  key: string;
  label: string;
  testId?: string;
}

export interface BotOAuthConnectorCardProps {
  model: BotsWorkspaceModel;
  provider: PlatformConnectorProvider;
  authMode: ConnectorAuthMode;
  testIdPrefix: string;
  title: string;
  iconKind: BotServiceIconKind;
  disconnectedDescription: string;
  authGuide?: string;
  disconnectTitle: string;
  disconnectDescription: string;
  disconnectConfirmLabel: string;
  scopeHeading?: string;
  scopeOptions?: ConnectorScopeOption[];
  tokenPageUrl?: string;
  tokenPageLabel?: string;
  tokenPlaceholder?: string;
  tokenHelperText?: string;
  onSelectBot: (botId: string) => void;
  onOpenExternal?: (url: string) => Promise<void> | void;
}

/**
 * 统一的服务连接器卡片，覆盖 `oauth_device`、`oauth_browser` 与 `pat` 三种授权模式：
 * - 未连接 / 已过期：单一主动作按钮「连接 / 重连」（PAT 模式按需展开行内密码输入表单）
 * - 待授权：次级「重新获取」按钮 + 临时授权引导面板
 * - 已连接：单一「···」下拉菜单（更换访问令牌 / 重新检查连接 / 断开连接）
 */
export function BotOAuthConnectorCard({
  model,
  provider,
  authMode,
  testIdPrefix,
  title,
  iconKind,
  disconnectedDescription,
  authGuide,
  disconnectTitle,
  disconnectDescription,
  disconnectConfirmLabel,
  scopeHeading,
  scopeOptions,
  tokenPageUrl,
  tokenPageLabel,
  tokenPlaceholder,
  tokenHelperText,
  onSelectBot,
  onOpenExternal,
}: BotOAuthConnectorCardProps) {
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [editingToken, setEditingToken] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<{
    tone: "info" | "warning";
    text: string;
  } | null>(null);
  const [stoppingWatchId, setStoppingWatchId] = useState<string | null>(null);

  const accountIdentity = `${model.user?.id ?? ""}::${model.gatewayStatus?.authEpoch ?? 0}`;
  // 账号切换或会话代际变化时立即清空本地 PAT 表单与瞬态提示，避免将旧输入误提交到新账号。
  useEffect(() => {
    setEditingToken(false);
    setTokenInput("");
    setDisconnectOpen(false);
    setLocalError(null);
    setLocalNotice(null);
  }, [accountIdentity]);

  const state = model.connectors[provider];
  const mode: ConnectorAuthMode = state.authMode ?? authMode;
  const isConnected = state.status === "connected";
  const isPending =
    state.status === "pending_auth" &&
    Boolean(state.pendingAuth?.verificationUrl || state.pendingAuth?.userCode);
  const hasScope = (scope: string) => (state.scopes ?? []).includes(scope);

  const rawAuthUrl = useMemo(() => {
    const rawUrl = state.pendingAuth?.verificationUrl;
    if (!rawUrl) return "";
    if (provider === "dingtalk") {
      return resolveDingTalkAuthUrls(rawUrl, state.pendingAuth?.userCode).webUrl;
    }
    return rawUrl.trim();
  }, [provider, state.pendingAuth?.userCode, state.pendingAuth?.verificationUrl]);

  const authUrl = useMemo(() => validateSafeExternalAuthUrl(rawAuthUrl), [rawAuthUrl]);
  const hasUnsafeAuthUrl = Boolean(rawAuthUrl) && !authUrl;
  const safeTokenPageUrl = useMemo(() => validateSafeExternalAuthUrl(tokenPageUrl), [tokenPageUrl]);

  const activeWatches = useMemo(() => {
    const rows: Array<{
      id: string;
      botId: string;
      botName: string;
      refId: string;
      summary: string;
      status: string;
    }> = [];
    for (const bot of model.bots) {
      const watches = model.activeWatchesByBot[bot.id] ?? [];
      for (const w of watches) {
        if (w.provider !== provider || !w.active) continue;
        rows.push({
          id: w.id,
          botId: bot.id,
          botName: bot.name,
          refId: w.externalRefId,
          summary: w.targetSummary || w.externalRefId,
          status: w.lastStatus || "RUNNING",
        });
      }
    }
    return rows;
  }, [model.activeWatchesByBot, model.bots, provider]);

  const connectedIdentity = useMemo(() => {
    const parts: string[] = [];
    if (state.orgName) parts.push(state.orgName);
    parts.push(state.accountName || state.externalUserId || "已认证");
    if (state.tokenHint) parts.push(state.tokenHint);
    return parts.join(" · ");
  }, [state.accountName, state.externalUserId, state.orgName, state.tokenHint]);

  const copyText = (key: string, value?: string) => {
    if (!value) return;
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const openHttpsLink = async (rawUrl: string) => {
    setLocalError(null);
    const validated = validateSafeExternalAuthUrl(rawUrl);
    if (!validated) {
      setLocalError("仅允许打开 HTTPS 或本机回环授权链接，请确认网关配置后重试。");
      return;
    }
    try {
      if (onOpenExternal) {
        await onOpenExternal(validated);
      } else {
        window.open(validated, "_blank", "noopener,noreferrer");
      }
    } catch (cause) {
      setLocalError(
        cause instanceof Error
          ? `无法自动打开外部链接（${cause.message}），请复制授权链接手动打开。`
          : "无法自动打开外部链接，请复制授权链接手动打开。",
      );
    }
  };

  const handleStartConnect = async () => {
    if (busy) return;
    setLocalError(null);
    setLocalNotice(null);
    setBusy(true);
    const res = await model.startConnectorConnect(provider);
    setBusy(false);
    if (!res.ok) {
      if (res.error) setLocalError(res.error);
      return;
    }
    if (mode === "oauth_browser" && res.data?.pendingAuth?.verificationUrl) {
      await openHttpsLink(res.data.pendingAuth.verificationUrl);
    }
  };

  const handlePrimaryConnectClick = () => {
    setLocalError(null);
    setLocalNotice(null);
    if (mode === "pat") {
      if (editingToken) {
        setEditingToken(false);
        setTokenInput("");
      } else {
        setEditingToken(true);
      }
      return;
    }
    void handleStartConnect();
  };

  const handleSaveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const raw = tokenInput.trim();
    if (!raw) {
      setLocalError("请先粘贴访问令牌（PAT）");
      return;
    }
    setLocalError(null);
    setLocalNotice(null);
    setBusy(true);
    const res = await model.connectConnectorWithToken(provider, raw);
    setBusy(false);
    if (!res.ok) {
      setLocalError(res.error);
      return;
    }
    // 成功后立即清空内存中的明文令牌，避免保留在表单状态中。
    setTokenInput("");
    setEditingToken(false);
    void model.loadAllBotsToolOps();
    setLocalNotice({ tone: "info", text: `${title}已连接，凭据已在服务端加密保存。` });
  };

  const handleToggleScope = async (scope: string) => {
    if (busy) return;
    setBusy(true);
    const cur = state.scopes ?? [];
    const next = cur.includes(scope) ? cur.filter((x) => x !== scope) : [...cur, scope];
    await model.updateConnectorScopes(provider, next);
    setBusy(false);
  };

  const handleVerify = async (notify: boolean) => {
    if (busy) return;
    setLocalError(null);
    setLocalNotice(null);
    setBusy(true);
    setVerifying(true);
    const updated = await model.loadConnector(provider, true);
    void model.loadAllBotsToolOps();
    setVerifying(false);
    setBusy(false);
    if (!notify) return;
    if (updated?.status === "connected") {
      setLocalNotice({ tone: "info", text: `${title}连接正常。` });
    } else if (updated?.status === "expired") {
      setLocalNotice({ tone: "warning", text: `${title}授权已过期，请重新连接以恢复服务。` });
    } else if (updated?.status === "pending_auth") {
      setLocalNotice({
        tone: "info",
        text: "尚未检测到授权完成，完成登录后可再次检查状态或等待自动同步。",
      });
    } else {
      setLocalNotice({ tone: "warning", text: `${title}当前未连接。` });
    }
  };

  const handleConfirmDisconnect = async () => {
    setDisconnectOpen(false);
    if (busy) return;
    setBusy(true);
    setLocalError(null);
    setLocalNotice(null);
    const res = await model.disconnectConnector(provider);
    setBusy(false);
    if (res.ok) {
      setEditingToken(false);
      setTokenInput("");
      setLocalNotice({ tone: "info", text: `已断开${title}连接。` });
    } else {
      setLocalError(res.error || "断开连接失败，请稍后重试");
    }
  };

  const handleStopWatch = async (botId: string, watchId: string) => {
    if (stoppingWatchId) return;
    setLocalError(null);
    setLocalNotice(null);
    setStoppingWatchId(watchId);
    const res = await model.stopWatch(botId, watchId);
    setStoppingWatchId(null);
    if (!res.ok) {
      if (res.submissionUnknown) {
        setLocalNotice({
          tone: "warning",
          text: res.error || "网络中断，尚不确定是否已停止，正在刷新最新状态。",
        });
      } else {
        setLocalError(res.error || "停止关注失败，请稍后重试");
      }
    }
  };

  const effectiveError = localError || state.lastError;

  return (
    <section className="bot-svc-row-block" data-testid={`${testIdPrefix}-card`}>
      <div className="bot-service-head">
        <div className="bot-service-identity">
          <BotServiceIcon kind={iconKind} />
          <div className="bot-service-copy">
            <div className="bot-service-title-row">
              <h2>{title}</h2>
              {isConnected ? (
                <span className="bot-svc-state-inline">
                  <span className="bot-cap-dot is-ok" aria-hidden="true" />
                  <span>{verifying ? "检查中…" : "已连接"}</span>
                </span>
              ) : !state.available ? (
                <Badge tone="neutral">服务端暂未开启</Badge>
              ) : isPending ? (
                <span className="bot-svc-state-inline is-warn">
                  <span className="bot-cap-dot is-warn" aria-hidden="true" />
                  <span>等待完成授权</span>
                </span>
              ) : state.status === "expired" ? (
                <span className="bot-svc-state-inline is-warn">
                  <span className="bot-cap-dot is-warn" aria-hidden="true" />
                  <span>已过期</span>
                </span>
              ) : null}
            </div>
            <p className="bot-row-sub">
              {isConnected
                ? connectedIdentity
                : state.status === "expired"
                  ? "授权已过期，请重新连接以恢复服务"
                  : disconnectedDescription}
            </p>
          </div>
        </div>

        {/* 单一尾部控件：未连=主胶囊按钮，已连=··· 菜单 */}
        {isConnected ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label={`管理${title}`}
                  data-testid={`${testIdPrefix}-menu-btn`}
                >
                  <MoreHorizontal size={16} />
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              {mode === "pat" && (
                <DropdownMenuItem
                  onClick={() => {
                    setLocalError(null);
                    setLocalNotice(null);
                    setEditingToken(true);
                  }}
                >
                  <KeyRound size={14} />
                  更换访问令牌
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => void handleVerify(true)}>
                <CheckCircle2 size={14} />
                重新检查连接
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => setDisconnectOpen(true)}>
                <XCircle size={14} />
                断开连接
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button
            type="button"
            variant={isPending || (mode === "pat" && editingToken) ? "outline" : "default"}
            size="sm"
            shape="pill"
            disabled={busy || !state.available}
            onClick={handlePrimaryConnectClick}
            data-testid={`${testIdPrefix}-connect-btn`}
          >
            {busy
              ? "处理中…"
              : isPending
                ? "重新获取"
                : mode === "pat" && editingToken
                  ? "收起"
                  : state.status === "expired"
                    ? "重连"
                    : "连接"}
          </Button>
        )}
      </div>

      {localNotice && <Callout tone={localNotice.tone}>{localNotice.text}</Callout>}

      {effectiveError && (
        <BotErrorCallout
          error={effectiveError}
          fallbackSummary={`${title}暂时不可用`}
          fallbackGuidance="请确认网络环境与授权状态后重试，已有记录未受影响。"
        />
      )}

      {/* 待授权面板：oauth_device */}
      {mode === "oauth_device" && isPending && (
        <div className="bot-device-flow-box" data-testid={`${testIdPrefix}-pending-box`}>
          <p className="bot-row-sub">{authGuide || "请打开授权页并确认登录："}</p>
          {state.pendingAuth?.userCode && (
            <div className="bot-code-row">
              <code className="bot-device-code">{state.pendingAuth.userCode}</code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => copyText("code", state.pendingAuth?.userCode)}
              >
                {copiedKey === "code" ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === "code" ? "已复制" : "复制授权码"}
              </Button>
            </div>
          )}
          <div className="bot-form-row-actions">
            {authUrl && (
              <Button
                type="button"
                size="sm"
                onClick={() => void openHttpsLink(authUrl)}
                data-testid={`${testIdPrefix}-open-btn`}
              >
                <ExternalLink size={13} />
                打开授权页
              </Button>
            )}
            {authUrl && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => copyText("url", authUrl)}
                data-testid={`${testIdPrefix}-copy-url-btn`}
              >
                {copiedKey === "url" ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === "url" ? "已复制链接" : "复制授权链接"}
              </Button>
            )}
            {hasUnsafeAuthUrl && (
              <Callout tone="warning">
                服务端返回的授权链接不符合 HTTPS
                安全策略，已阻止打开与复制，请联系管理员检查网关配置。
              </Callout>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleVerify(true)}
              data-testid={`${testIdPrefix}-verify-btn`}
            >
              <RefreshCw size={13} />
              已完成授权？检查状态
            </Button>
          </div>
        </div>
      )}

      {/* 待授权面板：oauth_browser */}
      {mode === "oauth_browser" && isPending && (
        <div className="bot-device-flow-box" data-testid={`${testIdPrefix}-pending-box`}>
          <p className="bot-row-sub">{authGuide || "请在浏览器中打开授权链接完成登录："}</p>
          <div className="bot-form-row-actions">
            {authUrl && (
              <Button
                type="button"
                size="sm"
                onClick={() => void openHttpsLink(authUrl)}
                data-testid={`${testIdPrefix}-open-url-btn`}
              >
                <ExternalLink size={13} />
                前往浏览器授权
              </Button>
            )}
            {authUrl && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => copyText("url", authUrl)}
                data-testid={`${testIdPrefix}-copy-url-btn`}
              >
                {copiedKey === "url" ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === "url" ? "已复制链接" : "复制链接"}
              </Button>
            )}
            {hasUnsafeAuthUrl && (
              <Callout tone="warning">
                服务端返回的授权链接不符合 HTTPS
                安全策略，已阻止打开与复制，请联系管理员检查网关配置。
              </Callout>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleVerify(true)}
              data-testid={`${testIdPrefix}-verify-pending-btn`}
            >
              <RefreshCw size={13} />
              已完成授权？检查状态
            </Button>
          </div>
        </div>
      )}

      {/* PAT 绑定 / 更换表单（按需展开） */}
      {mode === "pat" && editingToken && (
        <form
          className="bot-device-flow-box"
          onSubmit={(e) => void handleSaveToken(e)}
          data-testid={`${testIdPrefix}-pat-form`}
        >
          <div className="bot-pat-helper-row">
            <p className="bot-row-sub">
              {tokenHelperText || "在对应平台生成个人访问令牌并粘贴至下方："}
            </p>
            {safeTokenPageUrl && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void openHttpsLink(safeTokenPageUrl)}
                data-testid={`${testIdPrefix}-open-pat-page`}
              >
                <ExternalLink size={13} />
                {tokenPageLabel || "生成 PAT"}
              </Button>
            )}
          </div>
          <label className="bot-field">
            <span className="bot-field-label">{title}访问令牌</span>
            <Input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder={tokenPlaceholder || "粘贴 Personal Access Token"}
              autoComplete="off"
              data-testid={`${testIdPrefix}-pat-input`}
            />
          </label>
          <div className="bot-form-row-actions">
            <Button
              type="submit"
              size="sm"
              disabled={busy || !tokenInput.trim()}
              data-testid={`${testIdPrefix}-save-btn`}
            >
              {busy ? "验证并保存中…" : isConnected ? "更新令牌" : "保存并连接"}
            </Button>
            {isConnected && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setEditingToken(false);
                  setTokenInput("");
                  setLocalError(null);
                }}
                data-testid={`${testIdPrefix}-cancel-edit`}
              >
                暂不更换
              </Button>
            )}
          </div>
        </form>
      )}

      {/* 已连接扩展区：Scope 开关与 0-Token 后台监听 */}
      {isConnected && (Boolean(scopeOptions?.length) || activeWatches.length > 0) && (
        <div className="bot-connected-scopes">
          {scopeOptions && scopeOptions.length > 0 && (
            <div className="bot-field">
              <span className="bot-field-label">
                {scopeHeading || "已授权能力 · 高影响操作均需审批"}
              </span>
              <div className="bot-scope-chips">
                {scopeOptions.map((opt) => {
                  const enabled = hasScope(opt.key);
                  return (
                    <Button
                      key={opt.key}
                      type="button"
                      size="chip"
                      variant={enabled ? "secondary" : "outline"}
                      disabled={busy}
                      onClick={() => void handleToggleScope(opt.key)}
                      data-testid={opt.testId || `${testIdPrefix}-scope-${opt.key}`}
                    >
                      {enabled && <Check size={12} />}
                      {opt.label}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {activeWatches.length > 0 && (
            <div className="bot-global-threads">
              <span className="bot-field-label">后台监听中（{activeWatches.length}）</span>
              {activeWatches.map((w) => (
                <div key={w.id} className="bot-global-thread-row" data-testid={`svc-watch-${w.id}`}>
                  <div className="bot-global-thread-copy">
                    <strong>{w.summary}</strong>
                    <small>
                      {w.botName} · {w.refId}
                    </small>
                  </div>
                  <div className="bot-routine-actions">
                    <Badge tone="info" size="sm">
                      {w.status}
                    </Badge>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onSelectBot(w.botId)}
                    >
                      进入对话
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={stoppingWatchId === w.id}
                      aria-label={`停止监听 ${w.summary}`}
                      onClick={() => void handleStopWatch(w.botId, w.id)}
                      data-testid={`svc-watch-stop-${w.id}`}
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

      <ConfirmDialog
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        tone="destructive"
        title={disconnectTitle}
        description={disconnectDescription}
        confirmLabel={disconnectConfirmLabel}
        cancelLabel="保持连接"
        onConfirm={() => void handleConfirmDisconnect()}
      />
    </section>
  );
}
