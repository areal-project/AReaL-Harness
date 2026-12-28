import {
  Button,
  FeedbackNotice,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@areal/ui-web";
import { SettingsRow } from "@areal/harness-ui/compositions";
import { Check, CircleAlert, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RefreshIcon } from "./interfaceIcons.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { PlatformServices, UpdateState } from "./services.js";

export function UpdateIndicator({
  services,
  settings = false,
  reminder,
}: {
  services: Pick<
    PlatformServices,
    "openExternal" | "updateState" | "onUpdate" | "downloadUpdate" | "recoverUpdateResources"
  >;
  settings?: boolean;
  reminder?: "visible" | "hidden";
}) {
  const { t, locale } = useI18n();
  const [dismissed, setDismissed] = useState("");
  const [state, setUpdate] = useState<UpdateState | null>(null);
  const updateRevision = useRef(0);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setReadFailed(false);
    setUpdate(null);
    if (!services.updateState || !services.onUpdate) return;
    const revision = updateRevision.current;
    const off = services.onUpdate((state) => {
      updateRevision.current++;
      setReadFailed(false);
      setUpdate(state);
      if (state.status === "idle") setOpen(false);
    });
    void services
      .updateState()
      .then((state) => {
        if (updateRevision.current === revision) setUpdate(state);
      })
      .catch(() => {
        if (updateRevision.current === revision) setReadFailed(true);
      });
    return () => {
      updateRevision.current++;
      off();
    };
  }, [services, retry]);
  const readFailureNotice = readFailed && (
    <FeedbackNotice
      layout="stacked"
      tone="error"
      message={t("common.update.checkFailed")}
      actions={
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setOpen(false);
            setRetry((n) => n + 1);
          }}
        >
          {t("common.update.retryCheck")}
        </Button>
      }
    />
  );
  if (readFailed && settings && !reminder) return readFailureNotice;
  const update: UpdateState | null = readFailed
    ? { enabled: true, status: "error", checkFailed: true }
    : state;
  if (!update) return null;
  const code = update.diagnosticCode;
  const installationError =
    update.status === "error" &&
    Boolean(
      update.downloaded ||
      update.installing ||
      code === "UPDATE_INSTALL" ||
      code === "UPDATE_STOP_UNKNOWN",
    );
  const canDownload =
    update.status === "available" ||
    update.status === "ready" ||
    (update.status === "error" && !installationError && !readFailed);
  const needsResources = update.status === "deferred" && Boolean(update.downloaded);
  const diagnostic =
    typeof code === "string" &&
    /^(ERR_NETWORK_CHANGED|LIFECYCLE_BLOCKED|UPDATE_(CHECK|DOWNLOAD|INSTALL|SIGNATURE|CHECKSUM|TIMEOUT|BLOCKED|BUSY|STOP_UNKNOWN|RECOVERY))$/.test(
      code,
    )
      ? code
      : undefined;
  const errorDetail = installationError
    ? t("common.update.reopenHelp")
    : diagnostic === "ERR_NETWORK_CHANGED" || update.detail?.includes("ERR_NETWORK_CHANGED")
      ? t("common.update.networkChanged")
      : update.checkFailed || diagnostic === "UPDATE_CHECK"
        ? t("common.update.settingsRetry")
        : t("common.update.downloadFailed");
  const percent =
    typeof update.percent === "number" && Number.isFinite(update.percent)
      ? Math.max(0, Math.min(100, Math.round(update.percent)))
      : null;
  const performUpdate = async (action: () => Promise<UpdateState>, diagnosticCode: string) => {
    const revision = updateRevision.current;
    try {
      const state = await action();
      // 操作回包可能晚于后续状态事件到达，不能把安装状态退回下载中。
      if (updateRevision.current === revision) setUpdate(state);
    } catch {
      if (updateRevision.current === revision)
        setUpdate(
          (current) =>
            current && { ...current, status: "error", detail: undefined, diagnosticCode },
        );
    }
  };
  const titles = {
    available: "common.update.available",
    downloading: "common.update.downloading",
    ready: "common.update.ready",
    validating: "common.update.validating",
    deferred: "common.update.deferred",
    installing: "common.update.installing",
    error: installationError ? "common.update.installIncomplete" : "common.update.failed",
  } as const;
  const run = (action: "check" | "download" | "install") => {
    const submit = services.downloadUpdate;
    if (submit)
      void performUpdate(
        () => submit(action, update.version),
        action === "check"
          ? "UPDATE_CHECK"
          : action === "install"
            ? "UPDATE_INSTALL"
            : "UPDATE_DOWNLOAD",
      );
  };
  const ready = update.status === "ready";
  const offered = update.status === "available" || ready;
  const key = [update.status, update.version, update.lastCheckedAt].join("/");
  const action = ready ? "install" : update.version ? "download" : "check";
  const actionText = t(ready ? "common.update.restart" : "common.update.download");
  if (reminder) {
    if (
      reminder === "hidden" ||
      !update.enabled ||
      !offered ||
      !update.version ||
      !services.downloadUpdate ||
      dismissed === key
    )
      return null;
    return (
      <div className="areal-update-reminder">
        <FeedbackNotice
          layout="inline"
          tone="info"
          data-testid="areal-update-reminder"
          message={t("common.update.version", { version: update.version })}
          actions={
            <Button
              variant="ghost"
              size="sm"
              disabled={update.checking}
              onClick={() => run(action)}
            >
              {actionText}
            </Button>
          }
          onDismiss={() => setDismissed(key)}
        />
      </div>
    );
  }
  const recoveryButton =
    needsResources && services.recoverUpdateResources ? (
      <Button
        variant="default"
        size="sm"
        className={settings ? undefined : "w-full"}
        data-testid="areal-update-recover"
        aria-label={t("common.update.recoverLabel")}
        onClick={() => {
          if (services.recoverUpdateResources)
            void performUpdate(services.recoverUpdateResources, "UPDATE_RECOVERY");
        }}
      >
        {t("common.update.recover")}
      </Button>
    ) : null;
  if (settings) {
    const version = update.version ?? update.currentVersion;
    const result = update.checkFailed
      ? t("common.update.checkFailed")
      : update.status === "idle"
        ? t("common.update.current")
        : t(titles[update.status]);
    const checked =
      update.lastCheckedAt &&
      t("common.update.checked", {
        time: new Date(update.lastCheckedAt).toLocaleString(locale, {
          dateStyle: "short",
          timeStyle: "short",
        }),
      });
    return (
      <SettingsRow
        label={t("common.update.installedVersion", { version: update.currentVersion ?? "" })}
        description={
          update.enabled &&
          (update.checking
            ? t("common.update.checking")
            : [
                checked,
                (checked || update.status !== "idle") && result,
                update.version,
                update.status === "downloading" && percent !== null && `${percent}%`,
              ]
                .filter(Boolean)
                .join(" · "))
        }
        control={
          <div className="flex flex-wrap items-center gap-inline">
            {recoveryButton}
            {update.enabled && services.openExternal && version && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  void services.openExternal?.(
                    `https://github.com/areal-project/AReaL-Harness/releases/tag/gui-v${encodeURIComponent(version)}`,
                  )
                }
              >
                {t("common.update.notes")}
              </Button>
            )}
            {update.enabled &&
              services.downloadUpdate &&
              !installationError &&
              !update.downloaded &&
              !update.installing &&
              update.status !== "downloading" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={update.checking}
                  onClick={() => run("check")}
                >
                  {t(update.checkFailed ? "common.update.retryCheck" : "common.update.check")}
                </Button>
              )}
            {update.enabled &&
              services.downloadUpdate &&
              (offered || (canDownload && update.version)) && (
                <Button
                  variant="default"
                  size="sm"
                  disabled={update.checking}
                  onClick={() => run(action)}
                >
                  {offered ? actionText : t("common.update.retry")}
                </Button>
              )}
          </div>
        }
        detail={
          update.status === "error" ? (
            <FeedbackNotice
              tone="error"
              layout="stacked"
              message={errorDetail}
              detail={diagnostic}
            />
          ) : (
            needsResources && t("common.update.deferredHelp")
          )
        }
      />
    );
  }
  if (!update.enabled || update.status === "idle") return null;
  const title = t(titles[update.status]);

  const descriptions = {
    available: "common.update.availableHelp",
    downloading: "common.update.downloadingHelp",
    ready: "common.update.readyHelp",
    validating: "common.update.validatingHelp",
    deferred: "common.update.deferredHelp",
    installing: "common.update.installingHelp",
    error: installationError ? "common.update.reopenHelp" : "common.update.retryHelp",
  } as const;
  const downloading = update.status === "downloading";
  const busy = downloading || update.status === "validating" || update.status === "installing";
  const indeterminate = busy && (!downloading || percent === null);
  const versionTag = update.version ? `v${update.version.replace(/^v/, "")}` : null;
  const statusWithVersion = versionTag ? `${title} ${versionTag}` : title;
  const tooltip =
    downloading && percent !== null ? `${statusWithVersion} · ${percent}%` : statusWithVersion;
  const label = t("common.update.open", {
    state: downloading && percent !== null ? `${statusWithVersion} ${percent}%` : statusWithVersion,
  });
  const icon =
    update.status === "error" ? (
      <CircleAlert size={18} />
    ) : needsResources || update.status === "ready" ? (
      <Check size={18} />
    ) : busy ? (
      <RefreshIcon size={16} />
    ) : (
      <Download size={18} />
    );
  return (
    <div
      className="inline-flex shrink-0"
      data-testid="areal-update-status"
      data-state={update.status}
    >
      <span className="sr-only" role="status" aria-live="polite">
        {statusWithVersion}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon-lg"
              shape={busy ? "pill" : "default"}
              type="button"
              className="relative size-9 shrink-0"
              data-testid="areal-update-trigger"
              data-state={update.status}
              aria-label={label}
              title={tooltip}
            />
          }
        >
          <span className="areal-update-ring-frame" data-state={update.status}>
            {busy && (
              <svg
                className="areal-update-ring size-full"
                data-indeterminate={indeterminate || undefined}
                viewBox="0 0 36 36"
                aria-hidden="true"
              >
                <circle className="areal-update-ring-track" cx="18" cy="18" r="16" />
                <circle
                  className="areal-update-ring-value"
                  cx="18"
                  cy="18"
                  r="16"
                  pathLength="100"
                  strokeDasharray={indeterminate ? "24 76" : "100"}
                  strokeDashoffset={indeterminate ? 0 : 100 - (percent ?? 0)}
                  data-empty={!indeterminate && percent === 0 ? "true" : undefined}
                />
              </svg>
            )}
            {downloading && percent !== null ? (
              <span
                className="areal-update-ring-percent tabular-nums"
                data-testid="areal-update-percent"
                data-digits={percent >= 100 ? "3" : undefined}
              >
                {percent}%
              </span>
            ) : (
              icon
            )}
          </span>
          {(update.status === "available" || update.status === "ready") && (
            <span
              className="absolute top-1 right-1 size-[5px] rounded-pill bg-brand"
              aria-hidden="true"
            />
          )}
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="end"
          sideOffset={12}
          className="w-[304px] max-w-[min(304px,calc(100vw-var(--spacing-control-sm)),var(--available-width))] gap-[calc(var(--spacing-inline)*3/2)]"
          aria-label={t("common.update.panel")}
        >
          <div className="flex items-center gap-inline">
            <span
              className="inline-flex shrink-0 text-muted-foreground data-[state=error]:text-destructive"
              data-state={update.status}
              aria-hidden="true"
            >
              {icon}
            </span>
            <div>
              <PopoverTitle>{title}</PopoverTitle>
              {update.version && (
                <p className="mt-[3px] text-muted-foreground text-ui-sm tabular-nums">
                  {t("common.update.version", { version: update.version })}
                </p>
              )}
            </div>
          </div>
          {!readFailed && !(installationError && diagnostic) && (
            <PopoverDescription tone="foreground" className="m-0">
              {t(descriptions[update.status])}
            </PopoverDescription>
          )}
          {downloading && (
            <div className="grid gap-inline">
              <div className="flex justify-between gap-inline text-muted-foreground text-ui-sm">
                <span>
                  {percent === null
                    ? t("common.update.progressUnknown")
                    : t("common.update.progress")}
                </span>
                {percent !== null && (
                  <span className="text-foreground tabular-nums">{percent}%</span>
                )}
              </div>
              <div
                className="areal-update-progress h-1 overflow-hidden rounded-pill bg-secondary"
                data-testid="areal-update-progress"
                role="progressbar"
                aria-label={t("common.update.progress")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
                data-indeterminate={percent === null || undefined}
              >
                <span
                  style={{ transform: percent === null ? undefined : `scaleX(${percent / 100})` }}
                />
              </div>
            </div>
          )}
          {readFailureNotice ||
            (update.status === "error" && (!installationError || diagnostic) && (
              <FeedbackNotice
                tone="error"
                layout="stacked"
                message={errorDetail}
                detail={diagnostic}
              />
            ))}
          {canDownload && services.downloadUpdate ? (
            <Button
              variant="default"
              size="sm"
              className="w-full"
              data-testid="areal-update-download"
              aria-label={
                update.status === "ready"
                  ? t("common.update.restartVersion", { version: update.version ?? "" })
                  : update.version
                    ? t(
                        update.status === "error"
                          ? "common.update.retryVersion"
                          : "common.update.downloadVersion",
                        { version: update.version },
                      )
                    : t("common.update.retryCheck")
              }
              disabled={update.checking}
              onClick={() => run(action)}
            >
              {update.status === "available" ? <Download size={16} /> : <RefreshIcon size={16} />}
              {t(
                update.status === "error"
                  ? "common.update.retry"
                  : update.status === "ready"
                    ? "common.update.restart"
                    : "common.update.download",
              )}
            </Button>
          ) : (
            recoveryButton
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
