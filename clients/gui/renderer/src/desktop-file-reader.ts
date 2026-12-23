import { readHostBootstrap } from "@areal/client";

import type { FileOpenRequest } from "./services.js";
import { readFileOpenResult } from "./desktop-response.js";

export function desktopFileReader(bridge: {
  getHostTicket?: () => Promise<unknown>;
  fileOpen: (request: FileOpenRequest) => Promise<unknown>;
}) {
  return async (request: FileOpenRequest) => {
    if (request.operation !== "readImage" && request.operation !== "readPdf")
      return readFileOpenResult(await bridge.fileOpen(request));
    const bootstrap = readHostBootstrap(await bridge.getHostTicket?.());
    if (bootstrap.origin !== "areal-ui://app") throw new Error("Invalid desktop ticket");
    const endpoint = new URL(bootstrap.websocketUrl);
    endpoint.protocol = "http:";
    endpoint.pathname = "/host/media";
    const response = await fetch(endpoint, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { Authorization: `Bearer ${bootstrap.ticket}`, "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status === 413) throw new Error("文件超过 20 MB，请在外部应用中打开");
    if (!response.ok) throw new Error("无法读取工作区文件");
    return readFileOpenResult({
      mimeType: response.headers.get("content-type"),
      bytes: new Uint8Array(await response.arrayBuffer()),
    });
  };
}
