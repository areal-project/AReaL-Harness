import { useEffect, useRef, useState } from "react";
import type { RuntimeAction, RuntimeRequest } from "@areal/client";
import type { BrowserRuntimeStatus } from "@areal/client/protocol";
import { Button, FeedbackNotice, Input } from "@areal/ui";
import type { useBrowserLaunch } from "./useBrowserLaunch.js";
import { usePrefetchRevision } from "./useBrowserPrefetch.js";
import { usePolling } from "../lib/usePolling.js";
import { useI18n } from "../i18n/IntlProvider.js";

export type RuntimePanelProps = {
  request: RuntimeRequest;
  projectId: string;
  threadId: string;
  launch?: ReturnType<typeof useBrowserLaunch>;
  cancel?: () => void;
};

function mib(bytes: number) {
  return Math.ceil(bytes / 1048576);
}
export function RuntimePanel({ request, projectId, threadId, launch, cancel }: RuntimePanelProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<BrowserRuntimeStatus>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [mirror, setMirror] = useState("");
  const [archive, setArchive] = useState("");
  const [descriptor, setDescriptor] = useState("");
  const sequence = useRef(0);
  const [opening, setOpening] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const revision = usePrefetchRevision();
  const observedRevision = useRef(revision);
  const pending = useRef(false);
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
      if (next.phase === "ready" && launch && input.action !== "cancel") {
        setOpening(true);
        try {
          await launch.ready();
        } catch {
          if (token === sequence.current) setUnconfirmed(true);
        } finally {
          if (token === sequence.current) setOpening(false);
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
    };
  }, [projectId, threadId, request]);
  useEffect(() => {
    if (!busy && status?.phase === "missing" && observedRevision.current !== revision)
      void refresh.current({ action: "status" });
  }, [busy, revision, status]);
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
            ? t("browserRuntime.ready", { version: status.version ?? "" })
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
      {status && !status.canManage && !unavailable && <p>{t("browserRuntime.readOnly")}</p>}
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
        {ready && launch && !opening && (
          <Button variant="default" disabled={busy} onClick={() => launch.queue()}>
            {t("browser.open")}
          </Button>
        )}
        {(failed || !installing) && (
          <Button variant="ghost" disabled={busy} onClick={() => void run({ action: "status" })}>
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
