import { Button, FeedbackNotice, Input } from "@areal/ui-web";
import { BrowserToolbar } from "./BrowserToolbar.js";
import { Download, Globe } from "lucide-react";
import { browserAddress, displayHost } from "./address.js";
import { useEffect, useRef, useState } from "react";
import type { RuntimeAction, RuntimeRequest } from "@areal/client";
import type { BrowserRuntimeStatus } from "@areal/client/protocol";
import type { useBrowserLaunch } from "./useBrowserLaunch.js";
import { usePrefetchRevision } from "./useBrowserPrefetch.js";
import { usePolling } from "../lib/usePolling.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { recordRendererError } from "../resilience/rendererErrorBuffer.js";

const DEFAULT_SLOW_DIAGNOSTIC_MS = 3_000;
const DEFAULT_SLOW_OPEN_MS = 6_000;

export type RuntimePanelProps = {
  request: RuntimeRequest;
  projectId: string;
  threadId: string;
  launch?: ReturnType<typeof useBrowserLaunch>;
  cancel?: () => void;
  slowDiagnosticMs?: number;
  slowOpenMs?: number;
};

function mib(bytes: number) {
  return Math.ceil(bytes / 1048576);
}
export function RuntimePanel({
  request,
  projectId,
  threadId,
  launch,
  cancel,
  slowDiagnosticMs = DEFAULT_SLOW_DIAGNOSTIC_MS,
  slowOpenMs = DEFAULT_SLOW_OPEN_MS,
}: RuntimePanelProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<BrowserRuntimeStatus>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [mirror, setMirror] = useState("");
  const [archive, setArchive] = useState("");
  const [descriptor, setDescriptor] = useState("");
  const address = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const openingToken = useRef(0);
  const activeOpens = useRef(0);
  const mounted = useRef(true);
  const [opening, setOpening] = useState(false);
  const [openingAttempt, setOpeningAttempt] = useState(0);
  const [slowDiagnosticLogged, setSlowDiagnosticLogged] = useState(false);
  const [openingSlow, setOpeningSlow] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [queued, setQueued] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const revision = usePrefetchRevision();
  const observedRevision = useRef(revision);
  const pending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function run(input: RuntimeAction) {
    if (pending.current) return;
    if (input.action === "cancel") launch?.clear();
    observedRevision.current = revision;
    const token = ++sequence.current;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const next = await request(projectId, threadId, input);
      if (token !== sequence.current) return;
      if (
        status?.operationId &&
        (next.reason === "cancelled" ||
          (next.operationId && status.operationId !== next.operationId))
      )
        launch?.clear();
      setStatus(next);
      if (
        next.phase === "ready" &&
        launch &&
        input.action !== "cancel" &&
        activeOpens.current === 0
      ) {
        const currentOpen = ++openingToken.current;
        activeOpens.current += 1;
        setOpening(true);
        setOpeningAttempt(currentOpen);
        setSlowDiagnosticLogged(false);
        setOpeningSlow(false);
        setUnconfirmed(false);
        try {
          await launch.ready();
        } catch (cause) {
          recordRendererError({
            source: "session-observation",
            scope: "browser.runtime.open",
            errorCode: "BROWSER_OPEN_FAILED",
            cause,
          });
          if (mounted.current && openingToken.current === currentOpen) {
            setQueued(false);
            setUnconfirmed(true);
          }
        } finally {
          if (openingToken.current === currentOpen) {
            activeOpens.current = Math.max(0, activeOpens.current - 1);
            // 即使在打开期间触发过副作用清理，组件仍挂载时也必须收敛 opening，避免永久卡在加载文案。
            if (mounted.current && activeOpens.current === 0) {
              setOpening(false);
              setSlowDiagnosticLogged(false);
              setOpeningSlow(false);
            }
          }
        }
      }
    } catch {
      if (token === sequence.current) setFailed(true);
    } finally {
      if (token === sequence.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }
  const refresh = useRef(run);
  refresh.current = run;
  useEffect(() => {
    void refresh.current({ action: "status" });
    return () => {
      sequence.current++;
      pending.current = false;
      if (mounted.current) setBusy(false);
    };
  }, [projectId, threadId, request]);
  useEffect(() => {
    if (!busy && status?.phase === "missing" && observedRevision.current !== revision)
      void refresh.current({ action: "status" });
  }, [busy, revision, status]);
  usePolling(
    () => {
      setSlowDiagnosticLogged(true);
      recordRendererError({
        source: "session-observation",
        scope: "browser.runtime.open",
        errorCode: "BROWSER_OPEN_SLOW",
      });
    },
    {
      enabled: opening && !slowDiagnosticLogged,
      intervalMs: slowDiagnosticMs,
      immediate: false,
      restartKey: openingAttempt,
    },
  );
  usePolling(
    () => {
      setOpeningSlow(true);
    },
    {
      enabled: opening && !openingSlow,
      intervalMs: slowOpenMs,
      immediate: false,
      restartKey: openingAttempt,
    },
  );
  const installing = status && ["installing", "verified", "starting"].includes(status.phase);
  usePolling(() => run({ action: "status" }), {
    enabled: !!installing && !failed,
    intervalMs: 600,
    immediate: false,
  });
  const missing = status?.phase === "missing";
  const ready = status?.phase === "ready";
  // 未配置受信任安装介质的本机构建不会投影摘要。摘要只用于说明原因，不能授予管理能力。
  const unavailable = missing && !status.canManage && !status.digest;
  const retry = missing && status.reason && status.reason !== "cancelled";
  const verifying =
    installing &&
    (status.phase !== "installing" || (status.bytes > 0 && status.received >= status.bytes));
  const readOnly = (missing || status?.phase === "installing") && !status.canManage && !unavailable;
  const readyLabel = t("browserRuntime.ready", { version: status?.version ?? "" }).trim();
  const retryOpening = (submission?: { url: string; value: string }) => {
    setSlowDiagnosticLogged(false);
    setOpeningSlow(false);
    setOpeningAttempt((value) => value + 1);
    setUnconfirmed(false);
    // ready 会在写入前显式核对原打开，重试期间的 Enter 也归到同一意图。
    const mode = launch?.retry(submission);
    if (submission) setQueued(true);
    if (mode === "joined") return;
    void run({ action: "status" });
  };
  const refreshStatus = async () => {
    if (launch && unconfirmed) {
      try {
        if (await launch.reconcile()) {
          if (mounted.current) setUnconfirmed(false);
          return;
        }
      } catch {
        /* 继续刷新运行时状态 */
      }
    }
    await run({ action: "status" });
  };
  const cancelOpening = () => {
    openingToken.current++;
    activeOpens.current = 0;
    pending.current = false;
    setOpening(false);
    setSlowDiagnosticLogged(false);
    setOpeningSlow(false);
    launch?.clear();
    cancel?.();
  };
  const openButton = ready && launch && !opening && (
    <Button
      variant="default"
      disabled={busy}
      onClick={() => {
        if (unconfirmed || launch.address) retryOpening();
        else launch.queue();
      }}
    >
      {t("browser.open")}
    </Button>
  );
  if (launch && !failed && (!status || ready || installing)) {
    const host = displayHost(launch.targetUrl);
    const percent = status?.bytes
      ? Math.min(100, Math.floor((status.received * 100) / status.bytes))
      : 0;
    const submit = (value: string) => {
      try {
        const url = browserAddress(value);
        setInvalid(false);
        if (launch.submit(url)) setQueued(true);
        else retryOpening({ url, value });
      } catch {
        setInvalid(true);
      }
    };
    return (
      <section className="browser-surface">
        <BrowserToolbar
          address={address}
          snapshot={{ url: launch.targetUrl, focusAddress: !launch.targetUrl && !!launch.address }}
          draft={launch.address}
          starting={!!launch.address}
          busy
          picking={false}
          run={(action, value) => {
            if (action === "navigate" && value) submit(value);
          }}
          canClear={false}
          canOpen={false}
        />
        {installing ? (
          <section className="browser-center browser-preparing">
            <div className="browser-orb">
              <Download />
            </div>
            <strong>{t("browser.chrome.preparing")}</strong>
            <progress
              max={100}
              value={status.bytes ? percent : undefined}
              aria-label={t("browser.chrome.preparing")}
            />
            <div role="status">
              {verifying
                ? t("browserRuntime.verifying")
                : t("browser.chrome.progress", {
                    received: mib(status.received),
                    total: mib(status.bytes) || 193,
                    percent,
                  })}
              {host && <p>{t("browser.chrome.target", { host })}</p>}
              {queued && <p>{t("browserRuntime.queued")}</p>}
            </div>
            {invalid && (
              <FeedbackNotice tone="warning" message={t("browserRuntime.invalidAddress")} />
            )}
            {readOnly && <p>{t("browserRuntime.readOnly")}</p>}
            {status.canManage && status.operationId && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void run({ action: "cancel", operationId: status.operationId! })}
              >
                {t("browser.chrome.cancel")}
              </Button>
            )}
          </section>
        ) : (
          <div className="browser-view">
            <div className="browser-center">
              <div className="browser-orb">
                <Globe />
              </div>
              <strong>{t("browser.chrome.address")}</strong>
              <p>{t("browser.chrome.intro")}</p>
              {invalid && (
                <FeedbackNotice tone="warning" message={t("browserRuntime.invalidAddress")} />
              )}
              {unconfirmed ? (
                <FeedbackNotice tone="warning" message={t("browser.candidate.failed")} />
              ) : (
                <p role="status">
                  {queued && (busy || opening || !status)
                    ? t("browserRuntime.queued")
                    : !status
                      ? t("browserRuntime.checking")
                      : opening
                        ? t("browserRuntime.opening")
                        : readyLabel}
                </p>
              )}
              {opening && openingSlow && (
                <>
                  <p>{t("browserRuntime.openingSlow")}</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button variant="secondary" size="sm" onClick={() => retryOpening()}>
                      {t("browserRuntime.retryOpen")}
                    </Button>
                    {cancel && (
                      <Button variant="ghost" size="sm" onClick={cancelOpening}>
                        {t("browserRuntime.cancelOpen")}
                      </Button>
                    )}
                  </div>
                </>
              )}
              {openButton}
              {unconfirmed && (
                <Button variant="ghost" disabled={busy} onClick={() => void refreshStatus()}>
                  {t("browserRuntime.refresh")}
                </Button>
              )}
            </div>
          </div>
        )}
      </section>
    );
  }
  return (
    <section className="flex min-w-0 flex-col gap-3 p-3">
      <h3>{t("browserRuntime.title")}</h3>
      {status?.schedulePreflight && status.canManage && (
        <FeedbackNotice tone="warning" message={t("browserRuntime.schedule")} />
      )}
      {(failed || retry) && <FeedbackNotice tone="warning" message={t("browserRuntime.error")} />}
      {unconfirmed && <FeedbackNotice tone="warning" message={t("browser.candidate.failed")} />}
      <p role="status" className="break-words text-ui-base text-foreground-subtle">
        {opening
          ? t("browserRuntime.opening")
          : ready
            ? readyLabel
            : unavailable
              ? t("browserRuntime.unsupportedBuild")
              : missing
                ? t("browserRuntime.sizes", {
                    download: mib(status.bytes) || 193,
                    installed: mib(status.expandedBytes) || 466,
                  })
                : installing
                  ? verifying
                    ? t("browserRuntime.verifying")
                    : t("browserRuntime.installing", {
                        percent: status.bytes
                          ? Math.floor((100 * status.received) / status.bytes)
                          : 0,
                        received: mib(status.received),
                        total: mib(status.bytes) || 193,
                      })
                  : status?.restartRequired
                    ? t("browserRuntime.restart")
                    : t("browserRuntime.checking")}
      </p>
      {readOnly && <p>{t("browserRuntime.readOnly")}</p>}
      {missing && status.canManage && !offline && status.reason === "blocked" && (
        <Input
          aria-label={t("browserRuntime.mirror")}
          placeholder={t("browserRuntime.mirror")}
          value={mirror}
          onChange={(e) => setMirror(e.target.value)}
        />
      )}
      {missing && status.canManage && offline && (
        <>
          <Input
            aria-label={t("browserRuntime.archive")}
            placeholder={t("browserRuntime.archive")}
            value={archive}
            onChange={(e) => setArchive(e.target.value)}
          />
          <Input
            aria-label={t("browserRuntime.descriptor")}
            placeholder={t("browserRuntime.descriptor")}
            value={descriptor}
            onChange={(e) => setDescriptor(e.target.value)}
          />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {missing && status.canManage && (
          <>
            {offline ? (
              <Button
                variant="default"
                disabled={busy || !archive || !descriptor}
                onClick={() => void run({ action: "import", archive, descriptor })}
              >
                {t("browserRuntime.verify")}
              </Button>
            ) : (
              <Button
                variant="default"
                disabled={busy}
                onClick={() =>
                  void run({
                    action: "install",
                    ...(mirror.trim() ? { mirror: mirror.trim() } : {}),
                  })
                }
              >
                {t(retry ? "browserRuntime.retry" : "browserRuntime.install")}
              </Button>
            )}
            <Button variant="secondary" disabled={busy} onClick={() => setOffline(!offline)}>
              {t(offline ? "browserRuntime.back" : "browserRuntime.import")}
            </Button>
          </>
        )}
        {installing && status.canManage && status.operationId && (
          <Button
            variant="default"
            disabled={busy}
            onClick={() => void run({ action: "cancel", operationId: status.operationId! })}
          >
            {t("browserRuntime.stop")}
          </Button>
        )}
        {missing && status.canManage && cancel && (
          <Button variant="ghost" disabled={busy} onClick={cancel}>
            {t("browserRuntime.cancel")}
          </Button>
        )}
        {openButton}
        {(failed || !installing) && (
          <Button variant="ghost" disabled={busy} onClick={() => void refreshStatus()}>
            {t("browserRuntime.refresh")}
          </Button>
        )}
      </div>
      {!launch && status && status.installedVersions.length > 0 && (
        <>
          {status.installedVersions.map((v) => (
            <p key={v.digest} className="break-all">
              {t("browserRuntime.version", {
                version: v.version,
                size: mib(v.expandedBytes),
                digest: v.digest.slice(0, 12),
              })}
            </p>
          ))}
          {status.canManage && (
            <div>
              <Button
                variant="secondary"
                disabled={busy || !status.installedVersions.some((v) => v.digest !== status.digest)}
                onClick={() => void run({ action: "prune" })}
              >
                {t("browserRuntime.prune")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
