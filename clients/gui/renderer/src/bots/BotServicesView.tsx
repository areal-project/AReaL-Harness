import React, { useEffect, useState } from "react";
import { Check, ChevronLeft, Copy, Laptop, MoreHorizontal, RefreshCw, Trash2 } from "lucide-react";
import { Badge, Callout, ConfirmDialog } from "@areal/ui";
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotErrorCallout } from "./BotErrorCallout.js";
import { BotOAuthConnectorCard } from "./BotOAuthConnectorCard.js";
import { BotServiceIcon } from "./BotServiceIcon.js";
import {
  ANTCODE_PAT_SETTINGS_URL,
  type DevicePairingPreview,
  type PlatformConnectorProvider,
  type UserDevice,
} from "./botTypes.js";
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
  focusProvider,
  onClearFocusProvider,
  onMobileBack,
  onSelectBot,
  onOpenExternal,
}: {
  model: BotsWorkspaceModel;
  focusProvider?: PlatformConnectorProvider | null;
  onClearFocusProvider?: () => void;
  onMobileBack?: () => void;
  onSelectBot: (botId: string) => void;
  onOpenExternal?: (url: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [category, setCategory] = useState<"apps" | "builtin">("apps");
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [showAddDevice, setShowAddDevice] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairFeedback, setPairFeedback] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairPreview, setPairPreview] = useState<DevicePairingPreview | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<UserDevice | null>(null);

  useEffect(() => {
    void model.loadAllConnectors("cached");
    void model.loadAllBotsToolOps();
    void model.loadUserDevices();
  }, [model.loadAllBotsToolOps, model.loadAllConnectors, model.loadUserDevices]);

  // 从聊天页的过期横幅点击“重新授权”跳入时，定位并聚焦对应服务的连接卡片。
  useEffect(() => {
    if (!focusProvider) return;
    setCategory("apps");
    if (typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(
        `[data-testid="bot-connector-${focusProvider}-card"]`,
      );
      if (card) {
        card.scrollIntoView?.({ behavior: "smooth", block: "center" });
        const focusTarget =
          card.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? card;
        focusTarget.focus();
      }
      onClearFocusProvider?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusProvider, onClearFocusProvider]);

  const handleRefreshAll = async () => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    try {
      await Promise.all([
        model.loadAllConnectors("verify-active"),
        model.loadAllBotsToolOps(),
        model.loadUserDevices(),
      ]);
    } finally {
      setRefreshingAll(false);
    }
  };

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const handleLookupPairCode = async () => {
    if (!pairCode.trim() || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    setPairError(null);
    const res = await model.lookupDevicePairing(pairCode.trim());
    setPairBusy(false);
    if (res.ok && res.preview) {
      setPairPreview(res.preview);
    } else {
      setPairPreview(null);
      setPairError(res.error || "配对码无效或已过期");
    }
  };

  const handleConfirmPair = async () => {
    if (!pairPreview || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    setPairError(null);
    const res = await model.confirmDevicePairing(pairPreview.code);
    setPairBusy(false);
    if (res.ok) {
      setPairPreview(null);
      setPairCode("");
      setShowAddDevice(false);
      setPairFeedback(`已确认授权“${res.deviceName || pairPreview.deviceName}”，等待电脑自动上线`);
    } else {
      setPairError(res.error || "配对确认失败");
    }
  };

  const onlineDeviceCount = model.userDevices.filter((d) => d.online).length;

  return (
    <div className="bot-subpage bot-subpage-quiet" data-testid="bot-services-view">
      <div className="bot-subpage-body bot-svc-col">
        <header className="bot-svc-head">
          <div className="bot-subpage-header-copy">
            {onMobileBack && (
              <span className="bot-mobile-back-btn">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("bots.mobile.backToList")}
                  onClick={onMobileBack}
                  data-testid="bot-mobile-back-services"
                >
                  <ChevronLeft size={15} />
                  <span>{t("bots.mobile.backToList")}</span>
                </Button>
              </span>
            )}
            <h1>{t("bots.services.title")}</h1>
            <p>{t("bots.services.quietSubtitle")}</p>
          </div>
          <div className="bot-subpage-header-actions">
            <SettingsSegmentedTabs
              value={category}
              onValueChange={setCategory}
              ariaLabel={t("bots.services.title")}
              items={[
                { value: "apps", label: t("bots.services.apps") },
                { value: "builtin", label: t("bots.services.builtin") },
              ]}
            />
            <Button
              type="button"
              variant="ghost-subtle"
              size="sm"
              shape="pill"
              disabled={refreshingAll}
              onClick={() => void handleRefreshAll()}
              data-testid="bot-services-refresh-all"
            >
              <RefreshCw size={13} />
              {refreshingAll ? "同步中…" : t("bots.services.sync")}
            </Button>
          </div>
        </header>

        {category === "apps" ? (
          <>
            <section className="bot-svc-group">
              <div className="bot-svc-group-title">{t("bots.services.groupPlatforms")}</div>
              <div className="bot-svc-group-list">
                <BotOAuthConnectorCard
                  key={`dingtalk:${model.user?.id ?? ""}:${model.gatewayStatus?.authEpoch ?? 0}`}
                  model={model}
                  provider="dingtalk"
                  authMode="oauth_device"
                  testIdPrefix="bot-connector-dingtalk"
                  title="钉钉"
                  iconKind="dingtalk"
                  disconnectedDescription="关联个人钉钉账号，支持单聊代发消息与感知同事回复"
                  authGuide="请打开授权页并选择“蚂蚁集团”确认登录："
                  disconnectTitle="断开钉钉连接？"
                  disconnectDescription="断开后所有 Bot 将停止代发钉钉消息与感知同事回复，历史记录不受影响，随时可重新授权。"
                  disconnectConfirmLabel="断开钉钉"
                  scopeHeading="已授权能力 · 发送前均需审批"
                  scopeOptions={[
                    {
                      key: "dm_send",
                      label: "单聊代发消息",
                      testId: "bot-connector-scope-dm-send",
                    },
                    {
                      key: "dm_read",
                      label: "自动读取单聊回复",
                      testId: "bot-connector-scope-dm-read",
                    },
                  ]}
                  onSelectBot={onSelectBot}
                  onOpenExternal={onOpenExternal}
                />

                <BotOAuthConnectorCard
                  key={`jiuzhou:${model.user?.id ?? ""}:${model.gatewayStatus?.authEpoch ?? 0}`}
                  model={model}
                  provider="jiuzhou"
                  authMode="oauth_browser"
                  testIdPrefix="bot-connector-jiuzhou"
                  title="九州发布"
                  iconKind="jiuzhou"
                  disconnectedDescription="完成内网 BUC 授权后，可查询发布单、经审批触发发布与监听进度"
                  authGuide="请在内网浏览器中打开授权链接完成 BUC 登录；若当前不在内网环境，可复制链接到内网电脑打开："
                  disconnectTitle="断开九州发布连接？"
                  disconnectDescription="断开后将清除服务端保存的九州 BUC 登录态，所有 Bot 将无法查询或触发九州发布，随时可重新授权。"
                  disconnectConfirmLabel="断开九州发布"
                  onSelectBot={onSelectBot}
                  onOpenExternal={onOpenExternal}
                />

                <BotOAuthConnectorCard
                  key={`antcode:${model.user?.id ?? ""}:${model.gatewayStatus?.authEpoch ?? 0}`}
                  model={model}
                  provider="antcode"
                  authMode="pat"
                  testIdPrefix="bot-connector-antcode"
                  title="AntCode 蚂蚁代码"
                  iconKind="antcode"
                  disconnectedDescription="绑定个人访问令牌后，可拉取代码、推送分支并经审批提交 PR"
                  disconnectTitle="断开 AntCode 连接？"
                  disconnectDescription="断开后将清除服务端加密保存的个人 PAT，所有 Bot 将无法继续拉取或推送 AntCode 仓库，随时可重新绑定。"
                  disconnectConfirmLabel="断开 AntCode"
                  tokenPageUrl={ANTCODE_PAT_SETTINGS_URL}
                  tokenPageLabel="前往生成 PAT"
                  tokenPlaceholder="粘贴 AntCode Personal Access Token"
                  tokenHelperText="在 AntCode 个人设置生成 PAT（勾选 api / read_repository / write_repository），凭证仅在服务端加密保存："
                  onSelectBot={onSelectBot}
                  onOpenExternal={onOpenExternal}
                />

                <BotOAuthConnectorCard
                  key={`arena:${model.user?.id ?? ""}:${model.gatewayStatus?.authEpoch ?? 0}`}
                  model={model}
                  provider="arena"
                  authMode="pat"
                  testIdPrefix="bot-connector-arena"
                  title="Arena 评测平台"
                  iconKind="arena"
                  disconnectedDescription="绑定 OpenAPI 令牌后，可运行评测、数据流水线与任务查询"
                  disconnectTitle="断开 Arena 连接？"
                  disconnectDescription="断开后将清除服务端加密保存的个人令牌，所有助手将停止调用 Arena 平台能力，随时可重新绑定。"
                  disconnectConfirmLabel="断开 Arena"
                  tokenPlaceholder="粘贴 Arena OpenAPI Token"
                  tokenHelperText="在 Arena 控制台账户管理页面生成个人 OpenAPI 令牌，凭证仅在服务端加密保存："
                  onSelectBot={onSelectBot}
                  onOpenExternal={onOpenExternal}
                />
              </div>
            </section>

            {/* 个人电脑（Devices） */}
            <section className="bot-svc-group">
              <div className="bot-svc-group-title">{t("bots.services.groupDevices")}</div>
              <div className="bot-svc-group-list" data-testid="bot-devices-card">
                <div className="bot-svc-row-block">
                  <div className="bot-service-head">
                    <div className="bot-service-identity">
                      <BotServiceIcon kind="devices" />
                      <div className="bot-service-copy">
                        <div className="bot-service-title-row">
                          <h2>个人电脑</h2>
                          {model.userDevices.length > 0 && (
                            <span className="bot-svc-state-inline">
                              <span
                                className={
                                  onlineDeviceCount > 0 ? "bot-cap-dot is-ok" : "bot-cap-dot"
                                }
                                aria-hidden="true"
                              />
                              <span>
                                {onlineDeviceCount > 0
                                  ? `${onlineDeviceCount} 台在线`
                                  : `${model.userDevices.length} 台已绑定`}
                              </span>
                            </span>
                          )}
                        </div>
                        <p className="bot-row-sub">
                          绑定本机电脑，授权指定 Bot 远程协助开发与运行允许目录下的项目。
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant={showAddDevice ? "outline" : "secondary"}
                      size="sm"
                      shape="pill"
                      onClick={() => setShowAddDevice((open) => !open)}
                      data-testid="bot-devices-add-btn"
                    >
                      {showAddDevice ? "收起" : "配对新电脑"}
                    </Button>
                  </div>

                  {pairFeedback && <Callout tone="info">{pairFeedback}</Callout>}
                  {pairError && (
                    <BotErrorCallout
                      error={pairError}
                      fallbackSummary="电脑配对暂时未能完成"
                      fallbackGuidance="已绑定的设备不受影响，请确认配对码与网络后重试。"
                    />
                  )}

                  {showAddDevice && (
                    <div className="bot-device-flow-box">
                      <div className="bot-field">
                        <span className="bot-field-label">
                          方式一：输入电脑终端显示的 6 位配对码
                        </span>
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
                              <span className="bot-svc-state-inline">
                                <span
                                  className={dev.online ? "bot-cap-dot is-ok" : "bot-cap-dot"}
                                  aria-hidden="true"
                                />
                                <span>{dev.online ? "在线" : "离线"}</span>
                              </span>
                              <Badge tone="neutral">{sandboxLabel(dev.maxSandboxMode)}</Badge>
                            </div>
                            <p className="bot-row-sub">
                              {dev.hostname} · {dev.os}/{dev.arch} · {dev.projects.length} 个项目
                            </p>
                          </div>
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={`管理电脑 ${dev.name}`}
                                  data-testid={`user-device-menu-${dev.id}`}
                                >
                                  <MoreHorizontal size={15} />
                                </Button>
                              }
                            />
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                variant="destructive"
                                onClick={() => setRevokeTarget(dev)}
                              >
                                <Trash2 size={14} />
                                解绑此电脑
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>

            <p className="bot-row-sub">
              一次个人授权对当前账号下所有 Bot
              生效；凭证按用户严格隔离加密存储，发出的钉钉消息带“通过 AI 发送”标识。
            </p>
          </>
        ) : (
          <div className="bot-svc-group-list">
            <div className="bot-svc-row-block">
              <div className="bot-service-identity">
                <BotServiceIcon kind="knowledge" />
                <div className="bot-service-copy">
                  <div className="bot-service-title-row">
                    <h2>协作知识库</h2>
                    <span className="bot-svc-state-inline">
                      <span className="bot-cap-dot is-ok" aria-hidden="true" />
                      <span>已就绪</span>
                    </span>
                  </div>
                  <p className="bot-row-sub">
                    自动沉淀个人偏好、长期记忆、调研简报与结构化交付物，跨设备持续接力。
                  </p>
                </div>
              </div>
            </div>

            <div className="bot-svc-row-block">
              <div className="bot-service-identity">
                <BotServiceIcon kind="schedule" />
                <div className="bot-service-copy">
                  <div className="bot-service-title-row">
                    <h2>后台定时巡检</h2>
                    <span className="bot-svc-state-inline">
                      <span className="bot-cap-dot is-ok" aria-hidden="true" />
                      <span>已就绪</span>
                    </span>
                  </div>
                  <p className="bot-row-sub">
                    按日程追踪进展与异步委托，无变化保持安静，仅在有新进展或需审批时主动触达。
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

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
