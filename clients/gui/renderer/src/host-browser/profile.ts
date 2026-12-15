import { createElement, useRef, useState } from "react";
import { Button } from "@areal/ui";
import type { HostBrowser } from "@areal/client";
import type { BrowserFence } from "@areal/client/protocol";
import type { Data, PreviewRequest, PlatformServices } from "../services.js";
import { browserLabel } from "../browserPreview.js";
import { useI18n } from "../i18n/IntlProvider.js";

type PanelProps = {
  services: PlatformServices;
  projectId: string;
  threadId: string;
  pageId: string;
};

function webUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) throw Error("FORBIDDEN");
  const url = new URL(value);
  if (
    url.href !== value ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw Error("FORBIDDEN");
  return value;
}

// 仅发起请求的本机面板消费一次授权，订阅更新和历史结果没有打开能力。
export async function invoke(
  { services, ...owner }: PanelProps,
  operation: "external" | "devtools",
) {
  if (operation === "external" && !services.openExternal) throw Error("CAPABILITY_UNAVAILABLE");
  const result = await services.preview({ ...owner, operation, userIntent: true });
  if (operation === "external") await services.openExternal!(webUrl(result.webUrl));
  return { success: true };
}

function ProfileActions(props: PanelProps) {
  const { t } = useI18n();
  const pending = useRef(false);
  const [state, setState] = useState<"ready" | "busy" | "failed">("ready");
  async function run(operation: "external" | "devtools") {
    if (pending.current) return;
    pending.current = true;
    setState("busy");
    try {
      await invoke(props, operation);
      setState("ready");
    } catch {
      setState("failed");
    } finally {
      pending.current = false;
    }
  }
  return createElement(
    "div",
    { className: "preview-viewport-toolbar" },
    ...(["external", "devtools"] as const).map((op) =>
      createElement(
        Button,
        {
          key: op,
          size: "sm",
          variant: "ghost",
          disabled: state === "busy" || (op === "external" && !props.services.openExternal),
          onClick: () => void run(op),
        },
        browserLabel({ id: op === "external" ? "browser.openExternal" : "browser.devtools" }),
      ),
    ),
    state === "failed" && createElement("span", { role: "alert" }, t("browser.candidate.failed")),
  );
}

export const profile = {
  enabled: true,
  async data(browser: HostBrowser, params: Data): Promise<Data> {
    const op: unknown = params.operation;
    if (op === "importChrome") throw Error("importChrome retired");
    if (op !== "status" && op !== "clearCache" && op !== "clearAll") throw Error("INVALID_PARAMS");
    const { projectId, serviceGeneration } = browser.config.target;
    if (params.projectId !== undefined && params.projectId !== projectId) throw Error("FORBIDDEN");
    const status = await browser.query("browser.profile.query", {
      op: "status",
      projectId,
      serviceGeneration,
    });
    if (op === "status") return status;
    return browser.profileCommand(
      {
        op,
        projectId,
        serviceGeneration,
        profileId: status.target.profileId,
        expectedProfileGeneration: status.profileGeneration,
      },
      status.target,
    );
  },
  handles(request: PreviewRequest) {
    return request.operation === "external" || request.operation === "devtools";
  },
  async run(browser: HostBrowser, fence: BrowserFence, request: PreviewRequest): Promise<Data> {
    const op = request.operation;
    if (
      (op !== "devtools" && op !== "external") ||
      request.userIntent !== true ||
      request.projectId !== fence.page.target.projectId ||
      request.threadId !== fence.page.target.threadId ||
      request.pageId !== fence.page.pageId ||
      request.url !== undefined
    )
      throw Error("FORBIDDEN");
    const result = await browser.profileCommand({ op, fence });
    const step =
      op === "devtools" &&
      browser.interactive &&
      "state" in result &&
      result.state?.fence.pageGeneration === fence.pageGeneration + 1
        ? 1
        : 0;
    if (
      !("state" in result) ||
      !result.state ||
      result.state.owner !== "human" ||
      result.state.fence.controlEpoch !== fence.controlEpoch + step ||
      result.state.fence.pageGeneration !== fence.pageGeneration + step ||
      result.state.fence.documentGeneration !== fence.documentGeneration + step
    )
      throw Error("STALE_GENERATION");
    if (op === "external")
      return { webUrl: webUrl("webUrl" in result ? result.webUrl : undefined) };
    return { success: true };
  },
  panel(props: PanelProps) {
    return createElement(ProfileActions, { ...props, key: "profile" });
  },
};
