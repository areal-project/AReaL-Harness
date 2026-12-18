import { Button, Input } from "@areal/ui-web";
import { SettingsGroupCard } from "@areal/harness-ui/compositions";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { currentErrorText } from "../errors/currentErrorText.js";
import { errorCode, presentError } from "../errors/errorCopy.js";
import { Smartphone } from "lucide-react";
import { useI18n, formatUiMessage, type UiMessage } from "../i18n/IntlProvider.js";
import { MobileAdvancedNetwork, networkDiagnostics } from "./MobileAdvancedNetwork.js";
import { MobileAddDevice, type AddDeviceStep } from "./MobileAddDevice.js";
import { RelayServicePanel } from "./RelayServicePanel.js";
import { Disclosure } from "@areal/ui-web";
import { MobileDevices } from "./MobileDevices.js";
import "./MobileSettings.layout.css";
import "@areal/harness-ui/pairing.css";

import type { Action, CommandParams, Data, PlatformServices } from "../services.js";

type Tone = "good" | "warning" | "idle";
const credentialErrors = new Set([
  "remoteCredentialUnreadable",
  "storageAuthorizationRequired",
  "credentialHostRestartRequired",
  "storageLocked",
  "storageMissing",
]);

const connectionStatusErrors = new Set(["DISCONNECTED", "CORE_UNAVAILABLE", "TIMEOUT"]);

/**
 * 手机连接页：一张状态卡回答“手机现在能不能连”，下面是设备列表；
 * 替代中继与网络细节收进折叠区。默认优先通过账号托管中继一键连接。
 */
export function MobileSettings({
  action,
  projects,
  bots,
}: {
  action: Action;
  projects: Data[];
  bots?: PlatformServices["bots"];
}) {
  const { t } = useI18n();
  const [state, setState] = useState<Data>({ deviceGrants: [], pending: [] });
  const [error, setError] = useState<string | UiMessage>(""),
    [errorDetail, setErrorDetail] = useState(""),
    [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | UiMessage>("");
  const [statusErrorDetail, setStatusErrorDetail] = useState("");
  const [credentialError, setCredentialError] = useState("");
  const [invite, setInvite] = useState<Data | null>(null);
  const [inviteExpired, setInviteExpired] = useState(false);
  const [adding, setAdding] = useState(false);
  const [pairedName, setPairedName] = useState("");
  const [hostedConnecting, setHostedConnecting] = useState(false);
  const [hostedEnableFailed, setHostedEnableFailed] = useState(false);
  const [signInOpen, setSignInOpen] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authUsername, setAuthUsername] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const doneTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mountedRef = useRef(true);
  const hostedWaitSeqRef = useRef(0);
  const directUrl = useRef("");
  const run = async (request: CommandParams<"remoteControl">): Promise<Data | undefined> => {
    if (
      request.operation === "relayServiceStartLocal" ||
      request.operation === "relayServiceStopLocal" ||
      request.operation === "relayUse" ||
      request.operation === "disable" ||
      (request.operation === "enable" && request.authMode !== "bot")
    ) {
      hostedWaitSeqRef.current += 1;
      setHostedConnecting(false);
      setHostedEnableFailed(false);
    }
    setBusy(true);
    setError("");
    setErrorDetail("");
    try {
      const result = await action("remoteControl", request);
      setStatusError("");
      setStatusErrorDetail("");
      setCredentialError("");
      if (request.operation === "pair") {
        setInvite(result);
        setInviteExpired(false);
      } else if (request.operation === "relayRoomsList") {
        // 房间列表仅由中继管理面板消费，不覆盖整页连接状态。
      } else if (request.operation === "relayRoomRevoke") {
        const payload = result as Data | undefined;
        if (payload && typeof payload.enabled === "boolean") {
          setState(payload);
          if (payload.directUrl !== directUrl.current) setInvite(null);
          directUrl.current = payload.directUrl ?? "";
        } else {
          void action("remoteControl", { operation: "status" })
            .then((latest) => {
              setState(latest);
              directUrl.current = latest.directUrl ?? "";
            })
            .catch(() => {});
        }
      } else if (
        request.operation !== "networkPropose" &&
        request.operation !== "networkProposeScope"
      ) {
        const status = result as Data;
        setState(status);
        if (status.directUrl !== directUrl.current) setInvite(null);
        directUrl.current = status.directUrl ?? "";
      }
      return result ?? {};
    } catch (error) {
      const failure = error as Error & { code?: string };
      const presented = presentError(t, failure);
      if (credentialErrors.has(failure.code ?? "")) {
        setCredentialError(presented.message);
        return undefined;
      }
      setError(
        request.operation.startsWith("network") && typeof failure.code === "string"
          ? {
              id:
                networkDiagnostics[failure.code] ?? "settings.mobileSettings.networkStatusUnknown",
              values: { code: failure.code },
            }
          : presented.message,
      );
      setErrorDetail(presented.detail ?? "");
      // 变更出错后补拉一次权威状态，避免后台已启动或已记录诊断但界面停留在旧状态。
      if (request.operation !== "status") {
        void action("remoteControl", { operation: "status" })
          .then((latest) => {
            setState(latest);
            setStatusError("");
            setStatusErrorDetail("");
            directUrl.current = latest.directUrl ?? "";
          })
          .catch(() => {});
      }
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let live = true;
    const read = () =>
      action("remoteControl", { operation: "status" })
        .then((value) => {
          if (!live) return;
          setState(value);
          setStatusError("");
          setStatusErrorDetail("");
          directUrl.current = value.directUrl ?? "";
        })
        .catch((error) => {
          if (!live) return;
          const code = errorCode(error);
          const presented = presentError(t, error);
          setStatusErrorDetail(presented.detail ?? "");
          setStatusError(
            code && !connectionStatusErrors.has(code)
              ? presented.message
              : credentialErrors.has(code ?? "")
                ? currentErrorText(error)
                : {
                    id: "settings.mobileSettings.theHostIsOfflineOrTheBackground",
                    values: { value0: presented.message },
                  },
          );
        });
    void read();
    const timer = setInterval(() => {
      void read();
      setInvite((old) => {
        if (old && old.expiresAt <= Date.now()) {
          setInviteExpired(true);
          return null;
        }
        return old;
      });
    }, 2000);
    mountedRef.current = true;
    return () => {
      live = false;
      mountedRef.current = false;
      clearInterval(timer);
      clearTimeout(doneTimer.current);
    };
  }, [action, t]);

  const transport = state.enabled ? "relay" : "direct";
  const credentialHint = credentialError || state.migrationError;
  const reconnectUrl =
    transport === "relay"
      ? state.relayUrl
      : state.directUrl && state.directHostId
        ? `${state.directUrl}/#host=${encodeURIComponent(state.directHostId)}`
        : "";
  const relayConnected = Boolean(state["connected"]);
  const entryReady = transport === "relay" ? relayConnected : state.directEnabled;
  const pendingOperation: { requestId?: string; operation?: string } | null =
    state.pendingOperation && typeof state.pendingOperation === "object"
      ? state.pendingOperation
      : null;
  const botGateway = state.relayService?.botGateway as
    | {
        available?: boolean;
        relayBase?: string;
        configured?: boolean;
        signedIn?: boolean;
        source?: string;
        migratedFromLocal?: boolean;
      }
    | undefined;
  const hostedRelayBase = typeof botGateway?.relayBase === "string" ? botGateway.relayBase : "";
  const hostedRelayHost = (() => {
    try {
      return hostedRelayBase ? new URL(hostedRelayBase).host : "";
    } catch {
      return hostedRelayBase;
    }
  })();
  const hostedRelayAvailable = Boolean(botGateway?.available && hostedRelayBase);
  const hostedRelayConfigured = Boolean(
    (botGateway?.configured || botGateway?.available) && hostedRelayBase,
  );
  const migratedFromLocal = Boolean(botGateway?.migratedFromLocal);
  const hasActiveGrants =
    Array.isArray(state.deviceGrants) &&
    state.deviceGrants.some((device: Data) => device.status === "active");
  const localRelay =
    state.relay?.startsWith("http:") ||
    state.relayService?.local?.address === state.relay ||
    (Array.isArray(state.relayService?.profiles) &&
      state.relayService.profiles.some(
        (profile: Data) =>
          profile.kind === "local" && (profile.active || profile.origin === state.relay),
      ));
  const hostedRelayActive =
    Boolean(state.enabled) &&
    !localRelay &&
    (Boolean(hostedRelayBase && state.relay === hostedRelayBase) ||
      (Array.isArray(state.relayService?.profiles) &&
        state.relayService.profiles.some(
          (profile: Data) =>
            profile.kind === "bot" && (profile.active || profile.origin === state.relay),
        )));
  const localRelayFailed = localRelay && state.relayService?.local?.phase === "failed";
  const pending: Data | undefined = state.pending?.[0];
  const step: AddDeviceStep = pairedName ? "done" : pending ? "review" : "scan";
  const relayHost = (() => {
    try {
      return new URL(state.relay).host;
    } catch {
      return state.relay ?? "";
    }
  })();

  const status: { tone: Tone; title: string; description: string } = state.enabled
    ? relayConnected
      ? {
          tone: "good",
          title: t("settings.mobileConnect.ready"),
          description: t(
            localRelay
              ? "settings.relayService.readyLocal"
              : "settings.mobileConnect.readyViaRelay",
            { host: relayHost },
          ),
        }
      : localRelayFailed
        ? {
            tone: "warning",
            title: t("settings.mobileConnect.relayOffline"),
            description:
              state.relayService?.local?.error ||
              t("settings.mobileConnect.relayOfflineDescription", { host: relayHost }),
          }
        : hostedRelayActive
          ? {
              tone: "warning",
              title: t("settings.mobileConnect.relayOffline"),
              description:
                state.relayError ||
                t("settings.mobileConnect.hostedRelayOfflineDescription", { host: relayHost }),
            }
          : {
              tone: "warning",
              title: t("settings.mobileConnect.relayOffline"),
              description: t("settings.mobileConnect.relayOfflineDescription", { host: relayHost }),
            }
    : state.directEnabled
      ? reconnectUrl.startsWith("https://")
        ? {
            tone: "good",
            title: t("settings.mobileConnect.ready"),
            description: t("settings.mobileConnect.readyViaDirect", {
              host: new URL(state.directUrl).host,
            }),
          }
        : {
            tone: "warning",
            title: t("settings.mobileSettings.onlyABrowserOnThisComputerCan"),
            description: t("settings.mobileConnect.localOnlyDescription"),
          }
      : {
          tone: "idle",
          title: t("settings.mobileConnect.notSetUp"),
          description: hostedRelayAvailable
            ? t("settings.mobileConnect.notSetUpHostedDescription", { host: hostedRelayHost })
            : hostedRelayConfigured
              ? t("settings.mobileConnect.notSetUpSignInDescription", { host: hostedRelayHost })
              : t("settings.mobileConnect.notSetUpDescription"),
        };

  const pair = (targetTransport: "relay" | "direct" = transport) => {
    setInviteExpired(false);
    void run({ operation: "pair", transport: targetTransport });
  };
  const startAdding = (targetTransport: "relay" | "direct" = transport) => {
    setPairedName("");
    setAdding(true);
    pair(targetTransport);
  };
  const enableHostedAndAdd = async (overrideBase?: string) => {
    const base = overrideBase || hostedRelayBase;
    if (!base) return;
    const seq = ++hostedWaitSeqRef.current;
    setHostedConnecting(true);
    setHostedEnableFailed(false);
    try {
      // 始终交由 Host 侧按当前账号代际与服务端 rooms 权威核验复用或新建房间，不在前端按地址猜测。
      const enabledState = await run({ operation: "enable", authMode: "bot", confirmed: true });
      if (!mountedRef.current || hostedWaitSeqRef.current !== seq) return;
      if (!enabledState?.enabled) {
        setHostedEnableFailed(true);
        return;
      }
      const waitHostedReady = async (attempt: number): Promise<boolean> => {
        if (attempt >= 20 || !mountedRef.current || hostedWaitSeqRef.current !== seq) return false;
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (!mountedRef.current || hostedWaitSeqRef.current !== seq) return false;
        try {
          const latest = await action("remoteControl", { operation: "status" });
          if (!mountedRef.current || hostedWaitSeqRef.current !== seq) return false;
          setState(latest);
          directUrl.current = latest.directUrl ?? "";
          if (latest.enabled && latest["connected"] && latest.relay === base) return true;
        } catch {
          return false;
        }
        return waitHostedReady(attempt + 1);
      };
      const connected =
        (Boolean(enabledState["connected"]) && enabledState.relay === base) ||
        (await waitHostedReady(0));
      if (connected && mountedRef.current && hostedWaitSeqRef.current === seq) {
        startAdding("relay");
      }
    } finally {
      if (mountedRef.current && hostedWaitSeqRef.current === seq) {
        setHostedConnecting(false);
      }
    }
  };
  const submitBotAuth = async (event: FormEvent) => {
    event.preventDefault();
    if (authBusy) return;
    if (!bots?.available()) {
      setAuthError(t("settings.mobileConnect.signInUnavailable"));
      return;
    }
    const username = authUsername.trim();
    if (!username || !authPassword) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      const res =
        authMode === "register"
          ? await bots.register({ username, password: authPassword })
          : await bots.login({ username, password: authPassword });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setAuthError(res.error || t("settings.mobileConnect.signInUnavailable"));
        return;
      }
      setAuthPassword("");
      setSignInOpen(false);
      const latest = await action("remoteControl", { operation: "status" });
      if (!mountedRef.current) return;
      setState(latest);
      directUrl.current = latest.directUrl ?? "";
      const nextBase = latest.relayService?.botGateway?.relayBase;
      if (typeof nextBase === "string" && nextBase) {
        await enableHostedAndAdd(nextBase);
      }
    } catch (err) {
      if (mountedRef.current) {
        setAuthError(presentError(t, err).message || t("settings.mobileConnect.signInUnavailable"));
      }
    } finally {
      if (mountedRef.current) setAuthBusy(false);
    }
  };
  const closeAdding = () => {
    // 核对中的请求保留，用户可从横幅回来；只有还在等扫码时才作废邀请。
    if (invite && !pending && !pairedName) void run({ operation: "cancelPair" });
    clearTimeout(doneTimer.current);
    setAdding(false);
    setInvite(null);
    setInviteExpired(false);
    setPairedName("");
  };
  const review = async (request: CommandParams<"remoteControl">) => {
    const name = pending?.name ?? "";
    const result = await run(request);
    if (!result) return result;
    if (request.operation === "approve") {
      setInvite(null);
      setPairedName(name);
      doneTimer.current = setTimeout(closeAdding, 2000);
    } else if (request.operation === "reject" && !invite) closeAdding();
    return result;
  };

  return (
    <div
      className="settings-sections remote-settings"
      aria-label={t("settings.mobileSettings.phoneConnectionSettings")}
    >
      {pending && !adding && (
        <div className="remote-request" role="status">
          <Smartphone size={18} aria-hidden />
          <div>
            <strong>{t("settings.mobileConnect.requestTitle", { device: pending.name })}</strong>
            <small>{t("settings.mobileConnect.requestDescription")}</small>
          </div>
          <Button onClick={() => setAdding(true)}>
            {t("settings.mobileConnect.reviewRequest")}
          </Button>
        </div>
      )}
      <SettingsGroupCard layout="grid">
        <div className="remote-status" data-tone={status.tone}>
          <span className="remote-status-icon" aria-hidden>
            {status.tone === "idle" ? <Smartphone size={18} /> : <span className="remote-dot" />}
          </span>
          <div className="remote-status-text">
            <strong>{status.title}</strong>
            <small>{status.description}</small>
          </div>
          {state.enabled || state.directEnabled ? (
            <Button disabled={busy || !entryReady} onClick={() => startAdding()}>
              {t("settings.mobileConnect.addDevice")}
            </Button>
          ) : hostedRelayAvailable ? (
            <Button disabled={busy || hostedConnecting} onClick={() => void enableHostedAndAdd()}>
              {hostedConnecting
                ? t("settings.mobileConnect.enablingHosted")
                : t("settings.mobileConnect.enableHostedAndAdd")}
            </Button>
          ) : hostedRelayConfigured ? (
            <Button
              disabled={busy || authBusy}
              onClick={() => {
                setAuthError("");
                setSignInOpen((open) => !open);
              }}
            >
              {t("settings.mobileConnect.signInToEnable")}
            </Button>
          ) : (
            <Button
              disabled={busy}
              onClick={() => void run({ operation: "relayServiceStartLocal" })}
            >
              {t("settings.relayService.startLocal")}
            </Button>
          )}
        </div>
        {!state.enabled && !state.directEnabled && signInOpen && hostedRelayConfigured && (
          <form className="remote-relay-form" onSubmit={(event) => void submitBotAuth(event)}>
            <div className="remote-relay-actions">
              <Button
                type="button"
                size="sm"
                variant={authMode === "login" ? "default" : "outline"}
                disabled={authBusy}
                onClick={() => {
                  setAuthMode("login");
                  setAuthError("");
                }}
              >
                {t("settings.mobileConnect.signInModeLogin")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={authMode === "register" ? "default" : "outline"}
                disabled={authBusy}
                onClick={() => {
                  setAuthMode("register");
                  setAuthError("");
                }}
              >
                {t("settings.mobileConnect.signInModeRegister")}
              </Button>
            </div>
            <label>
              <span>{t("settings.mobileConnect.signInUsername")}</span>
              <Input
                aria-label={t("settings.mobileConnect.signInUsername")}
                autoComplete="username"
                value={authUsername}
                disabled={authBusy}
                onChange={(event) => setAuthUsername(event.target.value)}
              />
            </label>
            <label>
              <span>{t("settings.mobileConnect.signInPassword")}</span>
              <Input
                aria-label={t("settings.mobileConnect.signInPassword")}
                type="password"
                autoComplete={authMode === "register" ? "new-password" : "current-password"}
                value={authPassword}
                disabled={authBusy}
                onChange={(event) => setAuthPassword(event.target.value)}
              />
            </label>
            {authError && (
              <p className="remote-error" role="alert">
                {authError}
              </p>
            )}
            <div className="remote-relay-actions">
              <Button
                type="button"
                variant="outline"
                disabled={authBusy}
                onClick={() => {
                  setSignInOpen(false);
                  setAuthError("");
                }}
              >
                {t("settings.mobileConnect.signInCancel")}
              </Button>
              <Button type="submit" disabled={authBusy || !authUsername.trim() || !authPassword}>
                {authBusy
                  ? t("settings.mobileConnect.signingIn")
                  : authMode === "register"
                    ? t("settings.mobileConnect.registerSubmit")
                    : t("settings.mobileConnect.signInSubmit")}
              </Button>
            </div>
          </form>
        )}
        {migratedFromLocal && state.enabled && hasActiveGrants && (
          <p className="remote-muted" role="status">
            {t("settings.mobileConnect.migratedRescanNotice")}
          </p>
        )}
        {migratedFromLocal && !state.enabled && !hostedRelayAvailable && (
          <p className="remote-muted" role="status">
            {t("settings.mobileConnect.migratedSignInNotice")}
          </p>
        )}
        {((hostedRelayActive && !relayConnected) || (hostedEnableFailed && !state.enabled)) && (
          <div className="remote-relay-actions">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run({ operation: "relayServiceStartLocal" })}
            >
              {t("settings.relayService.switchToLocalFallback")}
            </Button>
          </div>
        )}
        {state.enabled ? (
          <p className="remote-muted" role="status">
            {t(
              localRelay
                ? "settings.relayService.localSelected"
                : "settings.mobileConnect.enrolled",
              { host: relayHost },
            )}
          </p>
        ) : state.directEnabled ? (
          <div className="flex">
            <Button
              disabled={busy}
              onClick={() => void run({ operation: "relayServiceStartLocal" })}
            >
              {t("settings.relayService.startLocal")}
            </Button>
          </div>
        ) : null}
        {!adding && pendingOperation?.requestId && (
          <div className="remote-status" data-tone="warning" role="status">
            <div className="remote-status-text">
              <strong>{t("settings.mobileConnect.pendingOperationTitle")}</strong>
              <small>
                {t("settings.mobileConnect.pendingOperationDescription", {
                  requestId: String(pendingOperation.requestId).slice(0, 8),
                })}
              </small>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void run({ operation: "status" })}
            >
              {t("settings.mobileConnect.checkPendingOperation")}
            </Button>
          </div>
        )}
        {!adding && credentialHint && (
          <p className="remote-error" role="alert">
            {credentialHint}
          </p>
        )}
      </SettingsGroupCard>
      {!adding && !credentialHint && (error || state.directError || statusError) && (
        <div className="remote-error" role="alert">
          <p>{formatUiMessage(t, error) || state.directError || formatUiMessage(t, statusError)}</p>
          {(errorDetail || (!error && !state.directError && statusErrorDetail)) && (
            <Disclosure variant="text-action" title={t("recovery.details")}>
              <code className="remote-muted">{errorDetail || statusErrorDetail}</code>
            </Disclosure>
          )}
        </div>
      )}
      <MobileDevices
        devices={state.deviceGrants ?? []}
        projects={projects}
        busy={busy}
        run={run}
        reconnectUrl={reconnectUrl ?? ""}
        error={credentialHint || formatUiMessage(t, error)}
      />
      <RelayServicePanel state={state} busy={busy} run={run} />
      <MobileAdvancedNetwork
        state={state}
        busy={busy}
        run={run}
        reconnectUrl={reconnectUrl ?? ""}
      />
      {adding && (
        <MobileAddDevice
          step={step}
          invite={invite}
          inviteExpired={inviteExpired}
          pending={pending}
          pairedName={pairedName}
          projects={projects}
          busy={busy}
          run={review}
          onRegenerate={() => pair()}
          onClose={closeAdding}
          error={formatUiMessage(t, error)}
        />
      )}
    </div>
  );
}
