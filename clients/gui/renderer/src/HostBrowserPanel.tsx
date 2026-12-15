import { desktopInput } from "./host-browser/desktopInput.js";
import { HostSelection, type Selection } from "./host-browser/HostSelection.js";
import { HumanResources } from "./host-browser/HumanResources.js";
import { PanelExiting } from "./app-shell/PanelPresence.js";
import { useContext, useEffect, useRef, useState } from "react";
import { browserFeatures } from "./host-browser-preview.js";
import { presentBrowserError } from "./errors/errorCopy.js";
import { browserLabel } from "./browserPreview.js";
import type { Action, Data, PreviewRequest } from "./services.js";
import { Button, Input, TitleTooltip } from "@areal/ui";
import { viewportPoint } from "@areal/client";
import type { PlatformServices } from "./services.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { useI18n } from "./i18n/IntlProvider.js";

export function HostBrowserPanel({
  action,
  services,
  projectId,
  threadId,
  pageId,
}: {
  action?: Action;
  services: PlatformServices;
  projectId: string;
  threadId: string;
  pageId: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const editor = useRef<HTMLSpanElement>(null);
  const viewport = useRef<{ width: number; height: number } | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [snapshot, setSnapshot] = useState<Data>();
  const selected = snapshot?.workspace?.selectedPageId ?? pageId;
  const [human, setHuman] = useState(false);
  const [selection, setSelection] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const [ready, setReady] = useState(false);
  const { t } = useI18n();
  const exiting = useContext(PanelExiting);
  useEffect(() => {
    if (exiting) return;
    const owner = { projectId, threadId, pageId };
    let alive = true;
    setFailure(undefined);
    const update = (value: Data | null) => {
      if (alive) {
        setSnapshot(value ?? undefined);
        // 试改命令自身也会短暂排空队列。期间隐藏编辑器，只有同一代、同一控制权才能恢复。
        setSelection((prev) =>
          prev &&
          (value?.browser?.control === "human" ||
            (value?.browser?.control === "transferring" && value.phase === "draining")) &&
          value.controlEpoch === prev.controlEpoch &&
          value.pageGeneration === prev.pageGeneration &&
          value.browser.pageId === prev.pageId &&
          value.documentGeneration === prev.documentGeneration
            ? prev
            : undefined,
        );
        setHuman(value?.browser?.control === "human");
      }
    };
    const unsubscribe = services.onPreviewEvent?.(() => {
      void services
        .preview({ projectId, threadId, operation: "state" })
        .then(update)
        .catch((cause) => {
          if (alive) setFailure(cause);
        });
    });
    const off = services.browserFrames?.((image, size) => {
      const target = canvas.current;
      if (!alive || !target) return;
      // 回调结束后 ImageBitmap 会被关闭。普通 JPEG 没有独立的 CSS 视口，拾取时用画布尺寸。
      viewport.current = size;
      target.width = image?.width ?? 0;
      target.height = image?.height ?? 0;
      const context = image && target.getContext("2d");
      if (image && context) context.drawImage(image, 0, 0);
      setReady(Boolean(image && context));
    });
    void services
      .preview({ ...owner, operation: "show" })
      .then(update)
      .catch((cause) => {
        if (alive) setFailure(cause);
      });
    return () => {
      alive = false;
      unsubscribe?.();
      off?.();
      void services.preview({ ...owner, operation: "hide" }).catch(() => {});
    };
  }, [services, projectId, threadId, pageId, exiting]);
  const owner = { projectId, threadId, pageId: selected };
  const interactive = snapshot?.interactive === true;
  const canBrowse = human || interactive;
  const documentGeneration = snapshot?.documentGeneration,
    pageGeneration = snapshot?.pageGeneration;
  useEffect(() => {
    if (!interactive || picking || selection || !canvas.current || !editor.current) return;
    return desktopInput(
      canvas.current,
      editor.current,
      () => viewport.current,
      async (event) => {
        await services.preview({
          projectId,
          threadId,
          pageId: selected,
          operation: "input",
          documentGeneration,
          pageGeneration,
          event,
        });
      },
      () => setFailure(new UiMessageError({ id: "browser.candidate.failed" })),
    );
  }, [
    interactive,
    services,
    projectId,
    threadId,
    selected,
    picking,
    selection,
    documentGeneration,
    pageGeneration,
  ]);
  async function run(request: PreviewRequest) {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const value = await services.preview(request);
      setSnapshot(value ?? undefined);
      setHuman(value?.browser?.control === "human");
    } catch (cause) {
      setFailure(cause);
    } finally {
      setBusy(false);
    }
  }
  async function act(point?: { x: number; y: number }) {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      if (!point) {
        const value = await services.preview({
          ...owner,
          operation: human ? "claim" : "takeover",
          userIntent: true,
        });
        setHuman(value.browser?.control === "human");
      } else if (human) {
        const { captureId } = await services.preview({ ...owner, operation: "captureRegion" });
        const { elementId } = await services.preview({
          ...owner,
          operation: "selectElement",
          captureId,
          ...point,
        });
        const check = await services.preview({
          ...owner,
          operation: "checkElement",
          captureId,
          elementId,
        });
        if (!check.valid) throw Error();
        setSelection({
          ...owner,
          captureId,
          elementId,
          documentGeneration: snapshot?.documentGeneration,
          controlEpoch: snapshot?.controlEpoch,
          pageGeneration: snapshot?.pageGeneration,
        });
      }
    } catch (cause) {
      setFailure(cause);
    } finally {
      setBusy(false);
    }
  }
  const notice = failure ? presentBrowserError(t, failure) : undefined;
  const message =
    snapshot?.phase === "failed" && (!notice || notice.code === "CONTROL_BUSY")
      ? t("errors.PROVIDER_LOST")
      : notice?.message;
  const featureProps = { ...owner, services, onError: setFailure };
  return (
    <section className="preview-panel">
      <div
        className="preview-viewport-toolbar"
        style={{ overflowX: "auto", justifyContent: "flex-start" }}
      >
        <Button
          size="sm"
          disabled={busy || !snapshot?.browser || snapshot.phase !== "ready"}
          onClick={() => void act()}
        >
          {t(human ? "browser.candidate.claim" : "browser.candidate.take")}
        </Button>
        {interactive && (
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={picking}
            disabled={busy || !!selection}
            onClick={async () => {
              if (!human && !picking) await act();
              setPicking(!picking);
            }}
          >
            {t("browser.candidate.pick")}
          </Button>
        )}
        {message && (
          <TitleTooltip title={notice?.detail}>
            <span role="alert">{message}</span>
          </TitleTooltip>
        )}
        {!message && (
          <span role="status">
            {t(ready ? "browser.candidate.connected" : "browser.candidate.wait")}
          </span>
        )}

        {snapshot?.workspace?.pages.map((tab: Data, index: number) => (
          <Button
            size="sm"
            variant="ghost"
            key={tab.pageId}
            title={tab.title}
            disabled={busy || !canBrowse}
            aria-pressed={selected === tab.pageId}
            onClick={() => void run({ ...owner, operation: "selectPage", pageId: tab.pageId })}
          >
            <span style={{ maxWidth: "24ch", overflow: "hidden", textOverflow: "ellipsis" }}>
              {index + 1} · {tab.url === "about:blank" ? "＋" : new URL(tab.url).hostname}
            </span>
          </Button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !canBrowse}
          aria-label={t("browser.open")}
          onClick={() => void run({ ...owner, operation: "newPage" })}
        >
          ＋
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !canBrowse}
          aria-label={t("browser.details.close")}
          onClick={() => void run({ ...owner, operation: "release", userIntent: true })}
        >
          ×
        </Button>
      </div>
      <form
        className="panel-toolbar browser-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          void run({
            ...owner,
            operation: "navigate",
            url: String(new FormData(event.currentTarget).get("url")),
          });
        }}
      >
        {(["back", "forward", "reload", "stop"] as const).map((operation, i) => (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            key={operation}
            aria-label={browserLabel({ id: "browser." + operation })}
            disabled={
              busy ||
              !canBrowse ||
              (i === 0 && !snapshot?.browser?.canGoBack) ||
              (i === 1 && !snapshot?.browser?.canGoForward)
            }
            onClick={() => void run({ ...owner, operation })}
          >
            {["←", "→", "↻", "■"][i]}
          </Button>
        ))}
        <div style={{ flex: 1, minWidth: 0 }}>
          <Input
            key={selected + snapshot?.url}
            name="url"
            defaultValue={snapshot?.url}
            disabled={busy || !canBrowse}
            aria-label={browserLabel({ id: "browser.addressPlaceholder" })}
          />
        </div>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          disabled={busy || !canBrowse}
          aria-label={browserLabel({ id: "browser.responsive.enter" })}
          onClick={() => {
            const rect = canvas.current?.getBoundingClientRect();
            if (rect)
              void run({
                ...owner,
                operation: "setViewport",
                viewport: {
                  mode: "device",
                  width: Math.min(1920, Math.round(rect.width)),
                  height: Math.min(1080, Math.round(rect.height)),
                },
              });
          }}
        >
          ↔
        </Button>
      </form>
      {human && services.hostBrowser && (
        <HumanResources
          key={JSON.stringify([projectId, threadId, selected, snapshot?.documentGeneration])}
          {...owner}
          services={services}
        />
      )}
      {browserFeatures.map((f) => f.enabled && f.panel(featureProps))}
      {selection &&
        selection.pageId === selected &&
        selection.documentGeneration === snapshot?.documentGeneration && (
          <div hidden={!human || snapshot?.phase !== "ready"}>
            <HostSelection
              key={selection.captureId}
              selection={selection}
              services={services}
              action={action}
              done={() => setSelection(undefined)}
            />
          </div>
        )}
      {interactive && (
        <span
          ref={editor}
          contentEditable
          role="textbox"
          aria-label={t("browser.details.label")}
          className="sr-only"
        />
      )}
      <canvas
        ref={canvas}
        aria-label={t("browser.details.label")}
        style={{ width: "100%", height: "100%", objectFit: "contain", minHeight: 0 }}
        onClick={(event) => {
          if (!human || !ready || selection || (interactive && !picking)) return;
          const target = event.currentTarget;
          const point = viewportPoint(
            target.getBoundingClientRect(),
            target,
            viewport.current ?? target,
            event.clientX,
            event.clientY,
          );
          if (point) {
            setPicking(false);
            void act(point);
          }
        }}
      />
    </section>
  );
}
