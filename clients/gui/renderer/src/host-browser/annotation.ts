import type { HostBrowser } from "@areal/client";
import type { BrowserAnnotationCommandParams, BrowserFence } from "@areal/client/protocol";
import {
  annotation as contract,
  editProperty,
} from "../../../packages/client/src/browser/annotation.js";
import type { Data, PreviewRequest, PlatformServices } from "../services.js";
import type { ReactNode } from "react";

const operations = new Set([
  "endRegion",
  "beginStyleTrial",
  "applyStyleTrial",
  "undoStyleTrial",
  "redoStyleTrial",
  "styleTrialState",
  "captureStyleTrialAfter",
  "clearStyleTrial",
]);
// 旧预览请求未携带版本。只使用当前客户端已确认的版本，不在冲突时自动重放。
const trials = new WeakMap<HostBrowser, { trialId: string; revision: number }>();
export const annotation = {
  enabled: true,
  handles(request: PreviewRequest) {
    return operations.has(request.operation);
  },
  async run(browser: HostBrowser, fence: BrowserFence, request: PreviewRequest): Promise<Data> {
    const { target, pageId } = fence.page;
    if (
      request.pageId !== pageId ||
      request.projectId !== target.projectId ||
      request.threadId !== target.threadId
    )
      throw Error("STALE_GENERATION");
    let params: BrowserAnnotationCommandParams;
    switch (request.operation) {
      case "styleTrialState": {
        const query = { op: request.operation, fence, trialId: request.trialId };
        contract.validate(query);
        return contract.state(await browser.query("browser.annotation.query", query));
      }
      case "endRegion":
        params = { op: request.operation, fence, captureId: request.captureId };
        break;
      case "beginStyleTrial":
        params = {
          op: request.operation,
          fence,
          captureId: request.captureId,
          selectionId: request.elementId,
        };
        break;
      case "applyStyleTrial":
      case "undoStyleTrial":
      case "redoStyleTrial":
      case "captureStyleTrialAfter":
      case "clearStyleTrial": {
        const trial = trials.get(browser);
        if (
          !trial ||
          trial.trialId !== request.trialId ||
          (request.revision !== undefined && request.revision !== trial.revision)
        )
          throw Error("STALE_GENERATION");
        params =
          request.operation === "applyStyleTrial"
            ? {
                op: request.operation,
                fence,
                ...trial,
                property: editProperty(request.property),
                value: request.value,
              }
            : { op: request.operation, fence, ...trial };
        if (
          params.op === "captureStyleTrialAfter" &&
          browser.interactive &&
          request.userIntent === true
        )
          params.userIntent = true;
        break;
      }
      default:
        throw Error("INVALID_PARAMS");
    }
    contract.validate(params);
    const result = await browser.command("browser.annotation.command", params);
    if (
      result.admissionState !== "accepted" ||
      result.state.owner !== "human" ||
      result.state.fence.controlEpoch !== fence.controlEpoch ||
      result.state.fence.documentGeneration !== fence.documentGeneration ||
      result.state.fence.pageGeneration !== fence.pageGeneration
    )
      throw Error("STALE_GENERATION");
    if ("trialId" in result) {
      if (
        ("trialId" in params && params.trialId !== result.trialId) ||
        result.revision !== ("revision" in params ? params.revision + 1 : 1)
      )
        throw Error("STALE_GENERATION");
      trials.set(browser, { trialId: result.trialId, revision: result.revision });
    }
    if (result.op === "clearStyleTrial") trials.delete(browser);
    if (
      result.op === "captureStyleTrialAfter" &&
      (result.mime !== "image/png" || !/^areal:\/\/blob\/[a-f0-9]{64}$/.test(result.mediaRef))
    )
      throw Error("CAPTURE_BLOCKED");
    return result;
  },
  panel(_props: {
    services: PlatformServices;
    projectId: string;
    threadId: string;
    pageId: string;
  }): ReactNode {
    return null;
  },
};
