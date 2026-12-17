import { Button, Input } from "@areal/ui-web";
import type { BrowserHumanFrame } from "@areal/client/protocol";
import { useRef, useState } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import type { PlatformServices } from "../services.js";

type Props = { services: PlatformServices; projectId: string; threadId: string; pageId: string };

export function HumanResources({ services, ...owner }: Props) {
  const { t } = useI18n();
  const [frames, setFrames] = useState<BrowserHumanFrame[]>();
  const [granted, setGranted] = useState<BrowserHumanFrame>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const request = { ...owner, userIntent: true } as const;
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function open(relativePath: string) {
    const scope = "exactHtml";
    const result = await services.preview({
      ...request,
      operation: "registerDocument",
      relativePath,
      scope,
    });
    await services.preview({
      ...request,
      operation: "openDocument",
      documentRef: result.documentRef,
      scope,
    });
  }
  async function discover() {
    const result = await services.preview({ ...request, operation: "discoverFrames" });
    setFrames(result.frames);
  }
  async function grant(
    frame: BrowserHumanFrame,
    operation: "authorizeFrameOrigin" | "reloadFrameOrigin" | "revokeFrameOrigin",
  ) {
    await services.preview({ ...request, ...frame, operation });
    setGranted(operation === "revokeFrameOrigin" ? undefined : frame);
    setFrames(undefined);
  }
  return (
    <div className="preview-viewport-toolbar">
      <form
        className="panel-toolbar browser-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          const path = String(new FormData(event.currentTarget).get("relativePath"));
          void run(() => open(path));
        }}
      >
        <Input
          required
          name="relativePath"
          aria-label={t("browser.details.relativeHtml")}
          placeholder={t("browser.details.relativeHtml")}
          disabled={busy}
        />
        <Button size="sm" type="submit" disabled={busy}>
          {t("browser.details.openHtml")}
        </Button>
      </form>
      {granted ? (
        <>
          <span>{granted.origin}</span>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void run(() => grant(granted, "reloadFrameOrigin"))}
          >
            {t("browser.details.reloadFrame")}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void run(() => grant(granted, "revokeFrameOrigin"))}
          >
            {t("browser.details.revokeSelected")}
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" disabled={busy} onClick={() => void run(discover)}>
            {t("browser.details.findFrames")}
          </Button>
          {frames?.length === 0 && <span role="status">{t("browser.details.emptyFrames")}</span>}
          {frames?.map((frame, index) => (
            <Button
              size="sm"
              key={frame.frameId}
              disabled={busy}
              onClick={() => void run(() => grant(frame, "authorizeFrameOrigin"))}
            >
              {t("browser.details.frameGrant")} {index + 1} · {frame.origin}
            </Button>
          ))}
        </>
      )}
      {failed && <span role="alert">{t("browser.candidate.failed")}</span>}
    </div>
  );
}
