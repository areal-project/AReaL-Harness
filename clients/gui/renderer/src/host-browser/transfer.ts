import { Button } from "@areal/ui-web";
import type { HostBrowser } from "@areal/client";
import type { BrowserFence } from "@areal/client/protocol";
import { isHostUuid } from "@areal/client/host-uuid";
import { transfer as commands } from "../../../packages/client/src/browser/transfer.js";
import type { Data, PreviewRequest, PlatformServices } from "../services.js";
import { createElement, useEffect, useState } from "react";
import { useTransientValue } from "../lib/useTransientFlag.js";
import { useI18n } from "../i18n/IntlProvider.js";

type Props = { services: PlatformServices; projectId: string; threadId: string; pageId: string };
function Download({ services, ...owner }: Props) {
  const { t } = useI18n();
  const { value: intent, trigger, clear } = useTransientValue<string>(30000);
  const [url, setUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { projectId, threadId, pageId } = owner;
  useEffect(() => {
    let alive = true,
      seq = 0;
    const refresh = () => {
      const version = ++seq;
      void services
        .preview({ operation: "state", projectId, threadId })
        .then((state) => {
          if (!alive || version !== seq) return;
          const address =
            state.browser?.control === "human" && state.workspace?.selectedPageId === pageId
              ? state.url
              : undefined;
          setUrl(address);
          if (!address) clear();
        })
        .catch(() => {
          if (alive) setUrl(undefined);
        });
    };
    const off = services.onPreviewEvent?.(refresh);
    refresh();
    return () => {
      alive = false;
      off?.();
    };
  }, [services, projectId, threadId, pageId, clear]);
  if (!url || !/^https?:\/\//.test(url)) return null;
  async function act() {
    setBusy(true);
    setFailed(false);
    try {
      const result = await services.preview(
        intent
          ? { ...owner, operation: "cancelFileHandoff", intentId: intent, userIntent: true }
          : { ...owner, operation: "allowNextDownload", url, userIntent: true },
      );
      if (result.intentId) trigger(result.intentId);
      else clear();
    } catch {
      setFailed(true);
      clear();
    } finally {
      setBusy(false);
    }
  }
  return createElement(
    "div",
    { className: "panel-toolbar browser-toolbar" },
    createElement(
      Button,
      { size: "sm", variant: "ghost", disabled: busy, onClick: () => void act() },
      t(intent ? "browser.details.cancelPermission" : "browser.details.allowDownload"),
    ),
    failed
      ? createElement("span", { role: "alert" }, t("browser.candidate.failed"))
      : intent
        ? createElement("span", { role: "status" }, t("browser.details.downloadHint"))
        : null,
  );
}

type Input =
  | PreviewRequest
  | (Pick<Props, "projectId" | "threadId" | "pageId"> & {
      operation: "openDocument" | "fileHandoff";
      userIntent: true;
      [key: string]: unknown;
    });
export const transfer = {
  enabled: true,
  handles(request: Input) {
    return commands.handles(request.operation);
  },
  async run(browser: HostBrowser, fence: BrowserFence, request: Input): Promise<Data> {
    const op = request.operation;
    const { target, pageId } = fence.page;
    if (
      !commands.handles(op) ||
      request.pageId !== pageId ||
      request.projectId !== target.projectId ||
      request.threadId !== target.threadId ||
      !("userIntent" in request) ||
      request.userIntent !== true
    )
      throw Error("FORBIDDEN");
    const params = commands.params(op, fence, request);
    const result = await browser.command("browser.transfer.command", params);
    if (
      !("state" in result) ||
      result.op !== op ||
      result.state.owner !== "human" ||
      result.state.fence.pageGeneration !== fence.pageGeneration ||
      result.state.fence.controlEpoch !== fence.controlEpoch ||
      result.state.fence.documentGeneration !== fence.documentGeneration ||
      (op === "registerDocument" &&
        (!("documentRef" in result) || !isHostUuid(result.documentRef))) ||
      (op === "discoverFrames" &&
        (!("frames" in result) ||
          result.frames.length > 64 ||
          result.frames.some(
            (frame) =>
              Object.keys(frame).length !== 4 ||
              !isHostUuid(frame.frameId) ||
              !Number.isSafeInteger(frame.revision) ||
              frame.revision < 0 ||
              frame.documentGeneration !== fence.documentGeneration ||
              !/^https?:/.test(frame.origin) ||
              new URL(frame.origin).origin !== frame.origin,
          ))) ||
      (op === "allowNextDownload" && (!("intentId" in result) || !isHostUuid(result.intentId))) ||
      (op === "fileHandoff" && (!("downloadId" in result) || !isHostUuid(result.downloadId)))
    )
      throw Error("Browser command unconfirmed");
    return result;
  },
  panel(props: Props) {
    return createElement(Download, { ...props, key: "transfer:" + props.pageId });
  },
};
