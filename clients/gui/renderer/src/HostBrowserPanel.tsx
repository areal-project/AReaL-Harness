import { Button, TitleTooltip } from "@areal/ui-web";
import { desktopInput } from "./host-browser/desktopInput.js";
import { HostSelection, type Selection } from "./host-browser/HostSelection.js";
import { HumanResources } from "./host-browser/HumanResources.js";
import { PanelExiting } from "./app-shell/PanelPresence.js";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BrowserToolbar, type BrowserAction } from "./host-browser/BrowserToolbar.js";
import { transfer } from "./host-browser/transfer.js";
import { invoke } from "./host-browser/profile.js";
import { browserAddress } from "./host-browser/address.js";
import {
  addConversationSelection,
  conversationSelectionScope,
  selectionLimitMessage,
} from "./conversationSelectionReference.js";
import { useTransientValue } from "./lib/useTransientFlag.js";
import { Globe, X } from "lucide-react";

import type { Action, Data } from "./services.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { presentBrowserError } from "./errors/errorCopy.js";
import { viewportPoint } from "@areal/client";
import type { PlatformServices } from "./services.js";
import { useI18n } from "./i18n/IntlProvider.js";

export function HostBrowserPanel({
  action,
  thread,
  fullAddress,
  initialAddress,
  services,
  projectId,
  threadId,
  pageId,
}: {
  action?: Action;
  thread?: Data;
  fullAddress?: boolean;
  initialAddress?: import("./host-browser/useBrowserLaunch.js").AddressDraft;
  services: PlatformServices;
  projectId: string;
  threadId: string;
  pageId: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const editor = useRef<HTMLSpanElement>(null);
  const viewport = useRef<{ width: number; height: number } | undefined>(undefined);
  const address = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initialAddress);
  const [tools, setTools] = useState(false);
  const [pickMode, setPickMode] = useState<"waiting" | "active">();
  const picking = pickMode !== undefined;
  const [snapshot, setSnapshot] = useState<Data>();
  const previousDocument = useRef<Data | undefined>(undefined);
  useLayoutEffect(() => {
    // 首次 show 接管仍在输入的草稿。换文档或失焦后页面地址变化时，恢复权威地址。
    const previous = previousDocument.current;
    if (
      snapshot &&
      previous &&
      (previous.documentGeneration !== snapshot.documentGeneration ||
        (!draft?.focused && previous.url !== snapshot.url))
    )
      setDraft(undefined);
    if (snapshot) previousDocument.current = snapshot;
  }, [snapshot, draft]);
  const selected = snapshot?.workspace?.selectedPageId ?? pageId;
  const human = snapshot?.browser?.control === "human";
  const [selection, setSelection] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [showFailed, setShowFailed] = useState(false);
  const {
    value: alert,
    trigger: notify,
    clear: dismiss,
  } = useTransientValue<{
    failure?: unknown;
    notice?: string;
  }>(3000);
  const failure = alert?.failure;
  const failed = snapshot?.phase === "failed";
  const [ready, setReady] = useState(false);
  const { t } = useI18n();
  const exiting = useContext(PanelExiting);
  const [visible, setVisible] = useState(
    () => !services.onWindowVisibility && (typeof document === "undefined" || !document.hidden),
  );
  useEffect(() => {
    if (services.onWindowVisibility) return services.onWindowVisibility(setVisible);
    if (typeof document === "undefined") return;
    const update = () => setVisible(!document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [services]);
  useEffect(() => {
    if (exiting || !visible) return;
    const owner = { projectId, threadId, pageId };
    let alive = true;
    setShowFailed(false);
    dismiss();
    const update = (value: Data | null) => {
      if (alive) {
        setSnapshot(value ?? undefined);
        if (value) setShowFailed(false);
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
      }
    };
    const unsubscribe = services.onPreviewEvent?.(() => {
      void services
        .preview({ projectId, threadId, operation: "state" })
        .then(update)
        .catch((cause) => {
          if (alive) notify({ failure: cause });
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
        if (alive) {
          setShowFailed(true);
          notify({ failure: cause });
        }
      });
    return () => {
      alive = false;
      unsubscribe?.();
      off?.();
      void services.preview({ ...owner, operation: "hide" }).catch(() => {});
    };
  }, [services, projectId, threadId, pageId, exiting, visible]);
  const owner = { projectId, threadId, pageId: selected };
  const interactive = snapshot?.interactive === true;
  const empty = snapshot?.url === "about:blank";
  const activeTurn = thread?.turns?.at(-1);
  const driving =
    snapshot?.browser?.control === "agent" &&
    activeTurn?.status === "inProgress" &&
    activeTurn.items?.some(
      (item: Data) =>
        item.tool === "browser_v1" &&
        item.status === "inProgress" &&
        (!item.arguments?.pageId || item.arguments.pageId === selected),
    );
  const live = useRef(snapshot);
  live.current = snapshot;
  const mounted = useRef(false);
  const selectionAttempt = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      selectionAttempt.current++;
    };
  }, []);
  useEffect(() => {
    if (!picking) return;
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      selectionAttempt.current++;
      setPickMode(undefined);
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [picking]);
  useEffect(() => {
    selectionAttempt.current++;
    setPickMode(undefined);
    setTools(false);
  }, [selected, snapshot?.pageGeneration, snapshot?.documentGeneration]);
  const control = snapshot?.browser?.control;
  // 接管回执可能先于新控制代际的首帧。见到首帧后才将清屏视为掉帧。
  const pickUnavailable =
    !snapshot?.browser ||
    snapshot.phase === "failed" ||
    snapshot.phase === "closing" ||
    control === "agent" ||
    control === "closed" ||
    (pickMode === "active" && !ready && !(busy && !interactive));
  useEffect(() => {
    if (pickUnavailable) {
      selectionAttempt.current++;
      setPickMode(undefined);
    } else if (pickMode === "waiting" && ready) {
      setPickMode((mode) => (mode === "waiting" ? "active" : mode));
    }
  }, [pickUnavailable, pickMode, ready]);
  const documentGeneration = snapshot?.documentGeneration,
    pageGeneration = snapshot?.pageGeneration;
  useEffect(() => {
    if (!interactive || picking || (tools && selection) || !canvas.current || !editor.current)
      return;
    return desktopInput(
      canvas.current,
      editor.current,
      () => viewport.current,
      async (event) => {
        if (
          event.kind === "mouse" &&
          event.action === "mouseMoved" &&
          !event.buttons &&
          live.current?.browser?.control !== "human"
        )
          return;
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
      () => notify({ failure: new UiMessageError({ id: "browser.candidate.failed" }) }),
    );
  }, [
    interactive,
    services,
    projectId,
    threadId,
    selected,
    picking,
    tools,
    selection,
    documentGeneration,
    pageGeneration,
  ]);
  function attach(url: string, rect?: Data) {
    if (
      !mounted.current ||
      live.current?.workspace?.workspaceId !== snapshot?.workspace?.workspaceId ||
      live.current?.documentGeneration !== documentGeneration ||
      live.current?.pageGeneration !== pageGeneration ||
      live.current?.workspace?.selectedPageId !== selected
    )
      throw Error("STALE_GENERATION");
    const location = new URL(url);
    if (!["http:", "https:"].includes(location.protocol)) throw Error("FORBIDDEN");
    const safeUrl = location.origin + location.pathname;
    const result = addConversationSelection(conversationSelectionScope(projectId, threadId), {
      id: crypto.randomUUID(),
      sourceSessionId: threadId,
      sourceRowId: "browser:" + selected,
      contentType: "tool",
      text: rect
        ? t("browser.chrome.elementRef", {
            url: safeUrl,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          })
        : t("browser.chrome.pageRef", { url: safeUrl }),
    });
    if (!result.ok) {
      notify({ notice: selectionLimitMessage(t, result.reason) });
    }
  }
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    dismiss();
    try {
      await fn();
    } catch (cause) {
      setPickMode(undefined);
      notify({ failure: cause });
    } finally {
      setBusy(false);
    }
  }
  function run(op: BrowserAction, value?: string) {
    if (op === "pick" && (picking || !ready)) {
      setPickMode(undefined);
      return;
    }
    setPickMode(undefined);
    void perform(async () => {
      if (op === "cache") {
        const result = await services.browserProfile?.({
          projectId,
          threadId,
          operation: "clearCache",
        });
        if (!result?.completed) throw Error("UNKNOWN");
        return;
      }
      if (
        (!human && !interactive) ||
        ((op === "pick" || op === "pause" || op === "resources") && !human)
      ) {
        const state = await services.preview({ ...owner, operation: "takeover", userIntent: true });
        if (state.browser?.control !== "human") throw Error("UNKNOWN");
        setSnapshot(state);
      }
      if (op === "pause") return;
      if (op === "pick") {
        setTools(false);
        setPickMode(human ? "active" : "waiting");
        return;
      }
      if (op === "resources") {
        setTools(!tools);
        return;
      }
      if (op === "external" || op === "devtools" || op === "standalone") {
        try {
          await invoke({ ...owner, services }, op);
        } catch (cause) {
          if (
            op !== "external" &&
            snapshot?.workspace?.pages.length > 1 &&
            presentBrowserError(t, cause).code === "CONTROL_BUSY"
          )
            throw new UiMessageError({ id: "browser.chrome.singleTab" });
          throw cause;
        }
        return;
      }
      if (op === "attach") {
        const result = await services.preview({
          ...owner,
          operation: "external",
          userIntent: true,
        });
        attach(result.webUrl);
        return;
      }
      const next = await services.preview(
        op === "navigate"
          ? { ...owner, operation: op, url: browserAddress(value ?? "") }
          : { ...owner, operation: op },
      );
      setDraft(undefined);
      setSnapshot(next);
    });
  }
  async function pick(point: { x: number; y: number }) {
    const attempt = ++selectionAttempt.current;
    const { captureId } = await services.preview({
      ...owner,
      operation: "captureRegion",
      userIntent: true,
    });
    if (attempt !== selectionAttempt.current) return;
    const { elementId, rect } = await services.preview({
      ...owner,
      operation: "selectElement",
      captureId,
      ...point,
    });
    if (attempt !== selectionAttempt.current) return;
    const check = await services.preview({
      ...owner,
      operation: "checkElement",
      captureId,
      elementId,
    });
    if (attempt !== selectionAttempt.current) return;
    if (!check.valid || !rect || live.current?.controlEpoch !== snapshot?.controlEpoch)
      throw Error("STALE_GENERATION");
    attach(snapshot?.url, rect);
    setSelection({
      ...owner,
      captureId,
      elementId,
      documentGeneration,
      controlEpoch: snapshot?.controlEpoch,
      pageGeneration,
    });
    setPickMode(undefined);
  }
  const presented = failure ? presentBrowserError(t, failure) : undefined;
  const message = failed
    ? t("errors.PROVIDER_LOST")
    : presented && !presented.code && !(failure instanceof UiMessageError)
      ? t("browser.candidate.failed")
      : (presented?.message ?? alert?.notice);
  useEffect(() => {
    if (exiting) dismiss();
  }, [exiting, dismiss]);
  return (
    <section className="browser-surface">
      <BrowserToolbar
        snapshot={snapshot}
        address={address}
        draft={!snapshot || draft?.value !== undefined ? draft : undefined}
        onCancelDraft={() => setDraft(undefined)}
        addressFailed={showFailed && !snapshot}
        busy={busy}
        picking={picking}
        run={run}
        fullAddress={fullAddress}
        canClear={!!services.browserProfile}
        canOpen={!!services.openExternal}
      />
      {driving && (
        <div className="browser-driving" role="status">
          <span>{t("browser.chrome.active")}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => run("pause")}>
            {t("browser.chrome.pause")}
          </Button>
        </div>
      )}
      <div className="browser-view">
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
          data-picking={picking || undefined}
          onClick={(event) => {
            if (!event.isTrusted || !human || !ready || !picking || busy) return;
            const target = event.currentTarget;
            const point = viewportPoint(
              target.getBoundingClientRect(),
              target,
              viewport.current ?? target,
              event.clientX,
              event.clientY,
            );
            if (point) void perform(() => pick(point));
          }}
        />
        {failed ? null : snapshot?.phase === "ready" && snapshot.browser?.inspecting ? (
          <span role="status" className="browser-center">
            {t("browser.chrome.inspecting")}
          </span>
        ) : empty ? (
          <div className="browser-center">
            <div className="browser-orb">
              <Globe />
            </div>
            <strong>{t("browser.chrome.empty")}</strong>
            <p>{t("browser.chrome.intro")}</p>
            <Button variant="outline" size="sm" onClick={() => address.current?.focus()}>
              {t("browser.chrome.address")}
            </Button>
          </div>
        ) : (
          <span role="status" className={ready ? "sr-only" : "browser-center"}>
            {t(ready ? "browser.candidate.connected" : "browser.candidate.wait")}
          </span>
        )}
        {picking && (
          <div className="browser-helper" role="status">
            {t("browser.chrome.helper")}
          </div>
        )}
        {((tools && human) || selection) && (
          <div
            className="browser-resources"
            hidden={!tools || !human || snapshot?.phase !== "ready"}
          >
            <Button size="xs" variant="ghost" onClick={() => setTools(false)}>
              {t("browser.details.close")}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void perform(async () => {
                  setSnapshot(
                    await services.preview({ ...owner, operation: "claim", userIntent: true }),
                  );
                  setTools(false);
                })
              }
            >
              {t("browser.candidate.claim")}
            </Button>
            {tools && human && services.hostBrowser && (
              <HumanResources {...owner} services={services} />
            )}
            {tools && human && transfer.panel({ ...owner, services })}
            {selection &&
              selection.pageId === selected &&
              selection.documentGeneration === documentGeneration && (
                <HostSelection
                  key={selection.captureId}
                  selection={selection}
                  services={services}
                  action={action}
                  done={() => setSelection(undefined)}
                />
              )}
          </div>
        )}
        {message && !exiting && (
          <TitleTooltip title={presented?.detail}>
            <div role="alert" className="browser-alert">
              <span>{message}</span>
              {!failed && (
                <Button
                  type="button"
                  variant="media-overlay"
                  size="icon-sm"
                  aria-label={t("recovery.dismiss")}
                  onClick={dismiss}
                >
                  <X aria-hidden="true" />
                </Button>
              )}
            </div>
          </TitleTooltip>
        )}
      </div>
    </section>
  );
}
