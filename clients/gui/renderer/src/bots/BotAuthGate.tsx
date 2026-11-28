import React, { useEffect, useRef, useState } from "react";
import { Settings2, Sparkles } from "lucide-react";
import { Callout, FeedbackNotice } from "@areal/ui";
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotMascot } from "./BotMascot.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";
import type { UsernameCheckResult } from "./botTypes.js";

export function BotAuthGate({
  model,
  onOpenGatewayConfig,
}: {
  model: BotsWorkspaceModel;
  onOpenGatewayConfig: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [checkInfo, setCheckInfo] = useState<UsernameCheckResult | null>(null);
  const checkTimerRef = useRef<number | null>(null);
  const lookupStateRef = useRef({ seq: 0, username: "", gatewayUrl: "" });

  const gatewayUrl = model.gatewayStatus?.gatewayUrl ?? "";
  const hasGateway = Boolean(gatewayUrl);

  // 仅当探测结果精确匹配当前输入的用户名时才视作可认领历史账号。
  const normalizedInput = username.trim().toLowerCase();
  const matchedUnclaimed = Boolean(
    checkInfo?.unclaimed &&
    normalizedInput.length >= 2 &&
    checkInfo.username.trim().toLowerCase() === normalizedInput,
  );
  const isClaiming = matchedUnclaimed && mode === "register";

  useEffect(() => {
    lookupStateRef.current.seq += 1;
    lookupStateRef.current.gatewayUrl = gatewayUrl;
    if (checkTimerRef.current !== null) {
      window.clearTimeout(checkTimerRef.current);
      checkTimerRef.current = null;
    }
    setCheckInfo(null);
  }, [gatewayUrl]);

  useEffect(() => {
    return () => {
      if (checkTimerRef.current !== null) window.clearTimeout(checkTimerRef.current);
    };
  }, []);

  const scheduleCheck = (raw: string) => {
    if (checkTimerRef.current !== null) {
      window.clearTimeout(checkTimerRef.current);
      checkTimerRef.current = null;
    }
    const trimmed = raw.trim();
    const seq = ++lookupStateRef.current.seq;
    lookupStateRef.current.username = trimmed;
    lookupStateRef.current.gatewayUrl = gatewayUrl;
    // 用户名变化时立即清除旧账号探测结果，避免旧认领状态误用到新输入的用户名。
    setCheckInfo(null);
    if (trimmed.length < 2 || !hasGateway) {
      return;
    }
    const expectedGateway = gatewayUrl;
    checkTimerRef.current = window.setTimeout(() => {
      void model.checkUsername(trimmed).then((res) => {
        if (
          lookupStateRef.current.seq !== seq ||
          lookupStateRef.current.username !== trimmed ||
          lookupStateRef.current.gatewayUrl !== expectedGateway
        ) {
          return;
        }
        setCheckInfo(res);
      });
    }, 350);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!hasGateway) {
      setErrorMsg(t("bots.auth.gatewayMissingTitle"));
      return;
    }
    const trimmedUser = username.trim();
    if (trimmedUser.length < 2) {
      setErrorMsg("请输入至少 2 位用户名");
      return;
    }
    if (password.length < 4) {
      setErrorMsg("密码长度至少为 4 位");
      return;
    }

    const submitSeq = lookupStateRef.current.seq;
    const submitGateway = gatewayUrl;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (mode === "register") {
        const res = await model.register({
          username: trimmedUser,
          password,
          displayName,
        });
        if (!res.ok) {
          setErrorMsg(res.error || "注册失败，请检查输入信息后重试");
        }
        return;
      }
      const res = await model.login({
        username: trimmedUser,
        password,
      });
      if (!res.ok) {
        if (res.unclaimed) {
          if (
            lookupStateRef.current.seq === submitSeq &&
            lookupStateRef.current.username === trimmedUser &&
            lookupStateRef.current.gatewayUrl === submitGateway
          ) {
            const chk = await model.checkUsername(trimmedUser);
            if (
              lookupStateRef.current.seq === submitSeq &&
              lookupStateRef.current.username === trimmedUser &&
              lookupStateRef.current.gatewayUrl === submitGateway
            ) {
              if (chk) setCheckInfo(chk);
              setMode("register");
              setErrorMsg("检测到历史迁移账号，请设置密码后点击“认领账号并登录”");
            }
          }
        } else {
          setErrorMsg(res.error || "登录失败，请核实用户名和密码");
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const primaryLabel = submitting
    ? t("bots.auth.submitting")
    : isClaiming
      ? t("bots.auth.submitClaim")
      : mode === "register"
        ? t("bots.auth.submitRegister")
        : t("bots.auth.submitLogin");

  return (
    <div className="bot-auth-stage" data-testid="bot-auth-gate">
      <div className="bot-auth-card">
        <div className="bot-auth-hero">
          <div className="bot-auth-mascot-wrap">
            <BotMascot shape="mint" color="#FF6B1A" size={64} interactive />
            <span className="bot-auth-spark-badge" aria-hidden="true">
              <Sparkles size={12} />
            </span>
          </div>
          <h1 className="bot-auth-title">{t("bots.title")}</h1>
          <p className="bot-auth-subtitle">{t("bots.auth.subtitle")}</p>
        </div>

        {!hasGateway && (
          <FeedbackNotice
            tone="warning"
            message={`${t("bots.auth.gatewayMissingTitle")}：${t("bots.auth.gatewayMissingDesc")}`}
            actions={
              <Button
                type="button"
                size="sm"
                onClick={onOpenGatewayConfig}
                data-testid="bot-auth-config-gateway-btn"
              >
                {t("bots.auth.configureGateway")}
              </Button>
            }
          />
        )}

        <SettingsSegmentedTabs
          value={mode}
          onValueChange={(next) => {
            setMode(next);
            setErrorMsg(null);
          }}
          ariaLabel={t("bots.auth.loginTab")}
          items={[
            { value: "login", label: t("bots.auth.loginTab") },
            {
              value: "register",
              label: matchedUnclaimed ? t("bots.auth.claimTab") : t("bots.auth.registerTab"),
            },
          ]}
        />

        {matchedUnclaimed && checkInfo && (
          <Callout tone="info">
            <strong>
              {t("bots.auth.claimBannerTitle", {
                username: checkInfo.username,
                count: checkInfo.botCount,
              })}
            </strong>
            <p>{t("bots.auth.claimBannerDesc")}</p>
            {mode !== "register" && (
              <div className="bot-card-actions">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setMode("register");
                    setErrorMsg(null);
                  }}
                  data-testid="bot-auth-switch-claim-btn"
                >
                  切换到认领账号
                </Button>
              </div>
            )}
          </Callout>
        )}

        {errorMsg && (
          <FeedbackNotice
            tone="error"
            message={errorMsg}
            onDismiss={() => setErrorMsg(null)}
            dismissLabel={t("common.close")}
          />
        )}

        <form className="bot-auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.auth.username")}</span>
            <Input
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                scheduleCheck(e.target.value);
              }}
              placeholder={t("bots.auth.usernamePlaceholder")}
              autoComplete="username"
              data-testid="bot-auth-username"
            />
          </label>

          {mode === "register" && (
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.auth.displayName")}</span>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t("bots.auth.displayNamePlaceholder")}
                data-testid="bot-auth-display-name"
              />
            </label>
          )}

          <label className="bot-field">
            <span className="bot-field-label">{t("bots.auth.password")}</span>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("bots.auth.passwordPlaceholder")}
              autoComplete={mode === "register" ? "new-password" : "current-password"}
              data-testid="bot-auth-password"
            />
          </label>

          <div className="bot-auth-actions">
            <Button
              type="submit"
              className="w-full"
              disabled={submitting || !hasGateway}
              data-testid="bot-auth-submit"
            >
              {primaryLabel}
            </Button>
          </div>
        </form>

        <div className="bot-auth-footer">
          <span className="bot-auth-gateway-pill">
            <span
              className={hasGateway ? "bot-sidebar-dot is-ok" : "bot-sidebar-dot is-warn"}
              aria-hidden="true"
            />
            <span className="bot-auth-gateway-host">
              {hasGateway
                ? gatewayUrl.replace(/^https?:\/\//, "")
                : t("bots.auth.gatewayMissingTitle")}
            </span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenGatewayConfig}
            data-testid="bot-auth-edit-gateway-btn"
          >
            <Settings2 size={14} />
            {t("bots.auth.configureGateway")}
          </Button>
        </div>
      </div>
    </div>
  );
}
