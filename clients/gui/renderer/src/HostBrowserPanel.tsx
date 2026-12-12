import { useEffect, useRef, useState } from "react";
import { Button } from "@areal/ui";
import { viewportPoint } from "@areal/client";
import type { PlatformServices } from "./services.js";
import { useI18n } from "./i18n/IntlProvider.js";

export function HostBrowserPanel({
  services,
  projectId,
  threadId,
  pageId,
}: {
  services: PlatformServices;
  projectId: string;
  threadId: string;
  pageId: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [human, setHuman] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const { t } = useI18n();
  useEffect(() => {
    const owner = { projectId, threadId, pageId };
    let alive = true;
    const off = services.browserFrames?.((image) => {
      const target = canvas.current;
      if (!target) return;
      target.width = image?.width ?? 0;
      target.height = image?.height ?? 0;
      if (image) target.getContext("2d")?.drawImage(image, 0, 0);
      setReady(Boolean(image));
    });
    void services
      .preview({ ...owner, operation: "show" })
      .then((value) => {
        if (alive) setHuman(value?.browser?.control === "human");
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      off?.();
      void services.preview({ ...owner, operation: "hide" }).catch(() => {});
    };
  }, [services, projectId, threadId, pageId]);
  async function act(point?: { x: number; y: number }) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const owner = { projectId, threadId, pageId };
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
        await services.preview({ ...owner, operation: "captureElement", elementId });
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="preview-panel">
      <div className="preview-viewport-toolbar">
        <Button size="sm" disabled={busy || !ready} onClick={() => void act()}>
          {t(human ? "browser.candidate.claim" : "browser.candidate.take")}
        </Button>
        {failed && <span role="alert">{t("browser.candidate.failed")}</span>}
        {!ready && !failed && <span role="status">{t("browser.candidate.wait")}</span>}
      </div>
      <canvas
        ref={canvas}
        aria-label={t("browser.details.label")}
        style={{ width: "100%", height: "100%", objectFit: "contain", minHeight: 0 }}
        onClick={(event) => {
          if (!human || !ready) return;
          const target = event.currentTarget;
          const point = viewportPoint(
            target.getBoundingClientRect(),
            target,
            { width: 800, height: 600 },
            event.clientX,
            event.clientY,
          );
          if (point) void act(point);
        }}
      />
    </section>
  );
}
