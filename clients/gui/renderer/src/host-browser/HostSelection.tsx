import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@areal/ui-web";
import { useEffect, useRef, useState } from "react";
import type { PlatformServices, Data, Action } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";

export type Selection = {
  projectId: string;
  threadId: string;
  pageId: string;
  documentGeneration: number;
  pageGeneration: number;
  controlEpoch: number;
  captureId: string;
  elementId: string;
};

type Trial = {
  trialId: string;
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
  stale: boolean;
};
type Props = {
  selection: Selection;
  services: PlatformServices;
  action?: Action;
  done: () => void;
};

export function HostSelection({ selection, services, action, done }: Props) {
  const { t } = useI18n();
  const [property, setProperty] = useState("background-color");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [failed, setFailed] = useState(false);
  const [trial, setTrial] = useState<Trial>();
  const [saved, setSaved] = useState(false);
  const [image, setImage] = useState<string>();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(
    () => () => {
      if (image) URL.revokeObjectURL(image);
    },
    [image],
  );
  const { projectId, threadId, pageId, elementId, captureId } = selection;
  const owner = { projectId, threadId, pageId };
  async function perform(fn: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    setSaved(false);
    setImage(undefined);
    try {
      await fn();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }
  async function refresh(trialId: string) {
    const value = await services.preview({ ...owner, operation: "styleTrialState", trialId });
    if (value.trialId !== trialId) throw Error("STALE_GENERATION");
    setTrial({
      trialId,
      revision: value.revision,
      canUndo: value.canUndo,
      canRedo: value.canRedo,
      stale: value.stale,
    });
  }
  async function begin() {
    const result = await services.preview({
      ...owner,
      operation: "beginStyleTrial",
      captureId,
      elementId,
    });
    setTrial({
      trialId: result.trialId,
      revision: result.revision,
      canUndo: false,
      canRedo: false,
      stale: true,
    });
    await refresh(result.trialId);
  }
  async function edit(
    op: "applyStyleTrial" | "undoStyleTrial" | "redoStyleTrial" | "captureStyleTrialAfter",
    property = "",
    value = "",
  ) {
    if (!trial || trial.stale) return;
    const scope = { ...owner, trialId: trial.trialId, revision: trial.revision };
    const result = await services.preview(
      op === "applyStyleTrial"
        ? { ...scope, operation: op, property, value }
        : {
            ...scope,
            operation: op,
            ...(op === "captureStyleTrialAfter" ? { userIntent: true as const } : {}),
          },
    );
    if (op === "captureStyleTrialAfter") await show(result);
    await refresh(trial.trialId);
  }
  async function show(result: Data) {
    if (!/^areal:\/\/blob\/[a-f0-9]{64}$/.test(result.mediaRef) || result.mime !== "image/png")
      throw Error("CAPTURE_BLOCKED");
    if (action) {
      const media = await action("media", {
        projectId,
        threadId,
        operation: "read",
        uri: result.mediaRef,
      });
      if (!media?.bytes?.length) throw Error("CAPTURE_BLOCKED");
      const blob = new Blob([new Uint8Array(media.bytes).buffer], { type: "image/png" });
      if (active.current) setImage(URL.createObjectURL(blob));
    }
    setSaved(true);
  }
  async function cancel() {
    if (trial)
      await services.preview({
        ...owner,
        operation: "clearStyleTrial",
        trialId: trial.trialId,
        revision: trial.revision,
      });
    else {
      await services.preview({ ...owner, operation: "cancelElementSelection", elementId });
      await services.preview({ ...owner, operation: "endRegion", captureId });
    }
    done();
  }
  return (
    <div
      className="preview-viewport-toolbar"
      style={{ overflowX: "auto", justifyContent: "flex-start" }}
    >
      {trial ? (
        <form
          className="panel-toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            void perform(() => edit("applyStyleTrial", property, String(fields.get("value"))));
          }}
        >
          <Select
            value={property}
            disabled={busy || trial.stale}
            onValueChange={(next) => {
              if (next) setProperty(next);
            }}
          >
            <SelectTrigger aria-label={t("browser.trial.property")}>
              <SelectValue>{property}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {[
                "background-color",
                "color",
                "font-size",
                "font-weight",
                "font-family",
                "letter-spacing",
                "line-height",
                "padding",
                "margin",
                "width",
                "height",
                "text",
                ...["padding", "margin"].flatMap((p) =>
                  ["top", "bottom", "left", "right"].map((side) => p + "-" + side),
                ),
              ].map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            name="value"
            disabled={busy || trial.stale}
            aria-label={t("browser.trial.value")}
            required
          />
          <Button size="sm" type="submit" disabled={busy || trial.stale}>
            {t("browser.trial.apply")}
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={busy || !trial.canUndo}
            onClick={() => void perform(() => edit("undoStyleTrial"))}
          >
            {t("browser.trial.undo")}
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={busy || !trial.canRedo}
            onClick={() => void perform(() => edit("redoStyleTrial"))}
          >
            {t("browser.trial.redo")}
          </Button>
          <Button
            variant="default"
            size="sm"
            type="button"
            disabled={busy || trial.stale}
            onClick={(event) => {
              if (event.isTrusted) void perform(() => edit("captureStyleTrialAfter"));
            }}
          >
            {t("browser.trial.after")}
          </Button>
        </form>
      ) : (
        <>
          <Button size="sm" disabled={busy || saved} onClick={() => void perform(begin)}>
            {t("browser.details.styleTrial")}
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={busy || saved}
            onClick={(event) => {
              if (!event.isTrusted) return;
              void perform(async () =>
                show(
                  await services.preview({
                    ...owner,
                    operation: "captureElement",
                    elementId,
                    userIntent: true,
                  }),
                ),
              );
            }}
          >
            {t("browser.trial.element")}
          </Button>
        </>
      )}
      <Button
        size="sm"
        disabled={busy}
        onClick={() => (saved && !trial ? done() : void perform(cancel))}
      >
        {t("browser.trial.close")}
      </Button>
      {failed && <span role="alert">{t("browser.candidate.failed")}</span>}
      {image && <img src={image} alt={t("browser.trial.element")} height={32} />}
      {saved && <span role="status">{t("browser.trial.saved")}</span>}
    </div>
  );
}
